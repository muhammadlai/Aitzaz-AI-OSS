/**
 * Pipeline capability — exposes the orchestration engine through the syscall
 * surface. The capability itself is public: each step is authorised against
 * the calling principal by the kernel as it executes, so an anonymous
 * pipeline can only chain public capabilities, while privileged steps require
 * a privileged caller — the tier model composes instead of being bypassed.
 */

import type { Principal } from '../../core/types.js';
import type { Capability } from '../capability.js';
import type { PipelineEngine, PipelineStepSpec } from '../pipeline.js';

export function pipelineCapabilities(engine: PipelineEngine): Capability[] {
  return [
    {
      name: 'pipeline.run',
      version: '1.0.0',
      description:
        'Executes an ordered pipeline of capability invocations with {{ input.* }} and ' +
        '{{ steps.<id>.result.* }} template dataflow. Steps are first-class kernel processes.',
      permission: 'public',
      timeoutMs: 30_000,
      input: {
        name: { type: 'string', maxLength: 100, description: 'Optional human-readable pipeline name.' },
        input: {
          type: 'object',
          default: {},
          description: 'Pipeline-level input, readable by steps as {{ input.<field> }}.',
        },
        steps: {
          type: 'array',
          required: true,
          minItems: 1,
          maxItems: 16,
          description:
            'Ordered steps: { id, capability, input?, priority?, maxAttempts?, onError?: "stop"|"continue" }.',
        },
      },
      handler: async (input, ctx) => {
        const principal: Principal = { id: ctx.owner, privileged: ctx.privileged };
        const record = await engine.run(
          {
            name: input.name as string | undefined,
            input: input.input as Record<string, unknown>,
            steps: input.steps as unknown as PipelineStepSpec[],
          },
          principal,
        );
        ctx.log('pipeline finished', { pipelineId: record.id, state: record.state });
        return record;
      },
    },
  ];
}
