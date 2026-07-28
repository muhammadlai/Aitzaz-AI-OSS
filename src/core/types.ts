/**
 * Shared kernel domain types for Nexus AI OS.
 */

/** Bindings supplied by the Cloudflare Workers runtime. */
export interface Env {
  /** Durable-ish persistence for kernel state. Optional in dev/test. */
  NEXUS_KV?: KVNamespace;
  /** Shared secret required by privileged control-plane routes. */
  NEXUS_API_KEY?: string;
  /** Deployment environment name. */
  ENVIRONMENT?: string;
  /** Build/version stamp injected at deploy time. */
  RELEASE?: string;
}

export type ProcessState = 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled';

export const TERMINAL_STATES: readonly ProcessState[] = ['succeeded', 'failed', 'cancelled'];

export function isTerminal(state: ProcessState): boolean {
  return TERMINAL_STATES.includes(state);
}

/** A unit of scheduled work owned by the kernel. */
export interface ProcessRecord {
  id: string;
  /** Capability the process invokes. */
  capability: string;
  /** Caller-supplied input, already validated against the capability schema. */
  input: Record<string, unknown>;
  state: ProcessState;
  priority: Priority;
  /** Owner principal (API key subject or `anonymous`). */
  owner: string;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  /** Result payload once the process reaches `succeeded`. */
  result: unknown;
  /** Populated when the process reaches `failed`. */
  error: { code: string; message: string; details: Record<string, unknown> } | null;
  attempts: number;
  maxAttempts: number;
  /** Wall-clock milliseconds spent executing. */
  durationMs: number | null;
  /** Free-form caller metadata echoed back on reads. */
  metadata: Record<string, unknown>;
}

export type Priority = 'low' | 'normal' | 'high';

export const PRIORITY_WEIGHT: Record<Priority, number> = {
  high: 0,
  normal: 1,
  low: 2,
};

export function isPriority(value: unknown): value is Priority {
  return value === 'low' || value === 'normal' || value === 'high';
}

/** Structured audit event emitted by the kernel event bus. */
export interface KernelEvent {
  id: string;
  at: string;
  type: string;
  processId: string | null;
  actor: string;
  data: Record<string, unknown>;
}

/** Authenticated principal for a request. */
export interface Principal {
  id: string;
  /** `true` when the caller presented a valid API key. */
  privileged: boolean;
}

export const ANONYMOUS: Principal = { id: 'anonymous', privileged: false };
