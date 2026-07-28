/**
 * Pipeline orchestration — deterministic multi-step programs over capabilities.
 *
 * A pipeline is an ordered list of steps; each step invokes a registered
 * capability as a first-class kernel process, so every step is authorised,
 * schema-validated, deadline-enforced and audited exactly like a direct
 * syscall. Data flows between steps through `{{ ... }}` template tokens that
 * reference the pipeline input and the results of earlier steps.
 *
 * Design decisions:
 *  - Sequential execution: step N may only read results of steps < N, which
 *    keeps ordering, failure semantics and the audit trail obvious.
 *  - Per-step failure policy: `onError: 'stop'` (default) halts the pipeline
 *    at the first failure ('failed'); 'continue' records the failure and
 *    proceeds, ending in state 'partial' when anything failed.
 *  - No nesting: a step may not invoke the pipeline capability itself, so
 *    execution depth is statically bounded at two (pipeline + steps).
 *  - Run history persists through the kernel memory engine (namespace
 *    `pipelines`), inheriting its durability and capacity semantics.
 */

import { KernelError, toKernelError } from '../core/errors.js';
import { newPipelineId } from '../core/ids.js';
import { isPriority, type Principal, type Priority } from '../core/types.js';
import type { Kernel } from './kernel.js';
import type { MemoryEngine } from './memory.js';

export const PIPELINE_NAMESPACE = 'pipelines';
export const MAX_PIPELINE_STEPS = 16;

const STEP_ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
const EXACT_TOKEN = /^\{\{\s*([^{}]+?)\s*\}\}$/;
const INLINE_TOKEN = /\{\{\s*([^{}]+?)\s*\}\}/g;
const PRIORITIES: readonly string[] = ['low', 'normal', 'high'];

export interface PipelineStepSpec {
  id: string;
  capability: string;
  input?: Record<string, unknown>;
  priority?: Priority;
  maxAttempts?: number;
  onError?: 'stop' | 'continue';
}

export interface PipelineSpec {
  name?: string;
  input?: Record<string, unknown>;
  steps: PipelineStepSpec[];
}

export interface StepResult {
  id: string;
  capability: string;
  state: 'succeeded' | 'failed';
  /** Null when the step failed before a process was created. */
  processId: string | null;
  result: unknown;
  error: { code: string; message: string } | null;
  attempts: number;
  durationMs: number | null;
}

export type PipelineState = 'succeeded' | 'failed' | 'partial';

export interface PipelineRecord {
  id: string;
  name: string | null;
  state: PipelineState;
  owner: string;
  input: Record<string, unknown>;
  steps: StepResult[];
  failedSteps: number;
  createdAt: string;
  finishedAt: string;
  durationMs: number;
}

/** Resolution context for template tokens. */
export interface TemplateContext {
  input: Record<string, unknown>;
  results: ReadonlyMap<string, StepResult>;
}

function unresolved(ref: string, reason: string): KernelError {
  return KernelError.badRequest(`Template reference "{{ ${ref} }}" cannot be resolved: ${reason}`, {
    reference: ref,
    reason,
  });
}

function lookupPath(root: unknown, segments: string[], ref: string): unknown {
  let current = root;
  for (const segment of segments) {
    if (current === null || typeof current !== 'object') {
      throw unresolved(ref, `"${segment}" was accessed on a non-object value`);
    }
    current = (current as Record<string, unknown>)[segment];
    if (current === undefined) {
      throw unresolved(ref, `"${segment}" does not exist`);
    }
  }
  return current;
}

function resolveReference(ref: string, ctx: TemplateContext): unknown {
  const trimmed = ref.trim();
  const segments = trimmed.split('.');
  const root = segments[0] as string;

  if (root === 'input') {
    if (segments.length < 2) throw unresolved(trimmed, 'use input.<field> to read pipeline input');
    return lookupPath(ctx.input, segments.slice(1), trimmed);
  }

  if (root === 'steps') {
    if (segments.length < 3 || segments[2] !== 'result') {
      throw unresolved(trimmed, 'use steps.<stepId>.result[.<path>] to read step output');
    }
    const stepId = segments[1] as string;
    const step = ctx.results.get(stepId);
    if (!step) {
      throw unresolved(trimmed, `step "${stepId}" has not run yet or does not exist`);
    }
    if (step.state === 'failed') {
      throw unresolved(trimmed, `step "${stepId}" failed and has no result`);
    }
    return lookupPath(step.result, segments.slice(3), trimmed);
  }

  throw unresolved(trimmed, `unknown root "${root}"; valid roots are "input" and "steps"`);
}

/**
 * Resolves template tokens inside a step input. A string consisting of exactly
 * one token resolves to the raw referenced value (preserving its type);
 * tokens embedded in longer strings interpolate (objects as JSON).
 */
export function resolveTemplates(value: unknown, ctx: TemplateContext): unknown {
  if (typeof value === 'string') {
    const exact = EXACT_TOKEN.exec(value);
    if (exact) return resolveReference(exact[1] as string, ctx);
    if (!INLINE_TOKEN.test(value)) return value;
    INLINE_TOKEN.lastIndex = 0;
    return value.replace(INLINE_TOKEN, (_whole, ref: string) => {
      const resolved = resolveReference(ref, ctx);
      return typeof resolved === 'string' ? resolved : JSON.stringify(resolved);
    });
  }
  if (Array.isArray(value)) {
    return value.map((item) => resolveTemplates(item, ctx));
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = resolveTemplates(v, ctx);
    }
    return out;
  }
  return value;
}

export interface PipelineEngineOptions {
  /** Capability steps may never invoke; defaults to the pipeline syscall itself. */
  selfName?: string;
}

export class PipelineEngine {
  private readonly selfName: string;

  constructor(
    private readonly kernel: Kernel,
    private readonly memory: MemoryEngine,
    options: PipelineEngineOptions = {},
  ) {
    this.selfName = options.selfName ?? 'pipeline.run';
  }

  /** Validates the spec before any step executes — failures here run nothing. */
  validate(spec: PipelineSpec): void {
    if (spec.name !== undefined && (typeof spec.name !== 'string' || spec.name.length > 100)) {
      throw KernelError.badRequest('name must be a string of at most 100 characters', { name: spec.name });
    }
    if (spec.input !== undefined) {
      if (typeof spec.input !== 'object' || spec.input === null || Array.isArray(spec.input)) {
        throw KernelError.badRequest('input must be a JSON object');
      }
    }
    if (!Array.isArray(spec.steps) || spec.steps.length < 1 || spec.steps.length > MAX_PIPELINE_STEPS) {
      throw KernelError.badRequest(`steps must be an array of 1-${MAX_PIPELINE_STEPS} entries`, {
        count: Array.isArray(spec.steps) ? spec.steps.length : null,
      });
    }

    const seen = new Set<string>();
    for (const raw of spec.steps) {
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        throw KernelError.badRequest('each step must be an object', { step: raw });
      }
      const step = raw as PipelineStepSpec;
      if (typeof step.id !== 'string' || !STEP_ID_PATTERN.test(step.id)) {
        throw KernelError.badRequest(
          'step id must start with a lowercase letter and contain only lowercase letters, digits and dashes (max 32 chars)',
          { id: step.id },
        );
      }
      if (seen.has(step.id)) {
        throw KernelError.badRequest(`duplicate step id "${step.id}"`, { id: step.id });
      }
      seen.add(step.id);

      if (typeof step.capability !== 'string' || !this.kernel.registry.has(step.capability)) {
        throw KernelError.badRequest(`step "${step.id}" references unknown capability "${String(step.capability)}"`, {
          id: step.id,
          capability: step.capability,
        });
      }
      if (step.capability === this.selfName) {
        throw KernelError.badRequest(
          `step "${step.id}" invokes ${this.selfName}; pipelines cannot nest (execution depth is bounded at two)`,
          { id: step.id, capability: step.capability },
        );
      }
      if (step.input !== undefined) {
        if (typeof step.input !== 'object' || step.input === null || Array.isArray(step.input)) {
          throw KernelError.badRequest(`step "${step.id}" input must be a JSON object`, { id: step.id });
        }
      }
      if (step.onError !== undefined && step.onError !== 'stop' && step.onError !== 'continue') {
        throw KernelError.badRequest(`step "${step.id}" onError must be "stop" or "continue"`, {
          id: step.id,
          onError: step.onError,
        });
      }
      if (step.priority !== undefined && !isPriority(step.priority)) {
        throw KernelError.badRequest(`step "${step.id}" priority must be one of: ${PRIORITIES.join(', ')}`, {
          id: step.id,
          priority: step.priority,
        });
      }
      if (
        step.maxAttempts !== undefined &&
        (!Number.isInteger(step.maxAttempts) || (step.maxAttempts as number) < 1 || (step.maxAttempts as number) > 5)
      ) {
        throw KernelError.badRequest(`step "${step.id}" maxAttempts must be an integer between 1 and 5`, {
          id: step.id,
          maxAttempts: step.maxAttempts,
        });
      }
    }
  }

  /**
   * Executes the pipeline end-to-end and persists a run record. The returned
   * record is always terminal; individual step failures never throw.
   */
  async run(spec: PipelineSpec, principal: Principal): Promise<PipelineRecord> {
    this.validate(spec);

    const id = newPipelineId();
    const startedMs = Date.now();
    const createdAt = new Date(startedMs).toISOString();
    await this.kernel.events.emit('pipeline.started', {
      actor: principal.id,
      data: { pipelineId: id, name: spec.name ?? null, stepCount: spec.steps.length },
    });

    const results = new Map<string, StepResult>();
    const ordered: StepResult[] = [];
    let failedSteps = 0;
    let halted = false;

    for (const step of spec.steps) {
      let stepResult: StepResult;
      try {
        const input = resolveTemplates(step.input ?? {}, {
          input: spec.input ?? {},
          results,
        }) as Record<string, unknown>;
        const record = await this.kernel.syscall(
          {
            capability: step.capability,
            input,
            priority: step.priority ?? 'normal',
            maxAttempts: step.maxAttempts ?? 1,
            metadata: { pipelineId: id, stepId: step.id },
          },
          principal,
        );
        stepResult = {
          id: step.id,
          capability: step.capability,
          state: record.state === 'succeeded' ? 'succeeded' : 'failed',
          processId: record.id,
          result: record.result,
          error: record.error ? { code: record.error.code, message: record.error.message } : null,
          attempts: record.attempts,
          durationMs: record.durationMs,
        };
      } catch (err) {
        // Faults raised before a process exists (template resolution,
        // authorisation, argument validation) still fail the step.
        const kernelError = toKernelError(err);
        stepResult = {
          id: step.id,
          capability: step.capability,
          state: 'failed',
          processId: null,
          result: null,
          error: { code: kernelError.code, message: kernelError.message },
          attempts: 0,
          durationMs: null,
        };
      }

      results.set(step.id, stepResult);
      ordered.push(stepResult);
      await this.kernel.events.emit(`pipeline.step_${stepResult.state}`, {
        actor: principal.id,
        data: {
          pipelineId: id,
          stepId: step.id,
          capability: step.capability,
          ...(stepResult.error ? { code: stepResult.error.code } : {}),
        },
      });

      if (stepResult.state === 'failed') {
        failedSteps++;
        if ((step.onError ?? 'stop') === 'stop') {
          halted = true;
          break;
        }
      }
    }

    const state: PipelineState = failedSteps === 0 ? 'succeeded' : halted ? 'failed' : 'partial';
    const finishedMs = Date.now();
    const record: PipelineRecord = {
      id,
      name: spec.name ?? null,
      state,
      owner: principal.id,
      input: spec.input ?? {},
      steps: ordered,
      failedSteps,
      createdAt,
      finishedAt: new Date(finishedMs).toISOString(),
      durationMs: finishedMs - startedMs,
    };

    await this.memory.put({
      namespace: PIPELINE_NAMESPACE,
      key: id,
      value: record as unknown as Record<string, unknown>,
      tags: ['pipeline', state],
      owner: principal.id,
    });
    await this.kernel.events.emit('pipeline.finished', {
      actor: principal.id,
      data: { pipelineId: id, state, failedSteps, durationMs: record.durationMs },
    });
    return record;
  }

  /** Reads a persisted run record or throws `E_NOT_FOUND`. */
  async getRecord(id: string): Promise<PipelineRecord> {
    const entry = await this.memory.get(PIPELINE_NAMESPACE, id);
    if (!entry) throw KernelError.notFound(`No pipeline run with id "${id}"`, { pipelineId: id });
    return entry.value as unknown as PipelineRecord;
  }

  /** Lists run records, newest first. */
  async listRecords(limit?: number): Promise<PipelineRecord[]> {
    const entries = await this.memory.list(PIPELINE_NAMESPACE, limit);
    return entries.map((entry) => entry.value as unknown as PipelineRecord);
  }
}
