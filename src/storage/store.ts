/**
 * Kernel persistence.
 *
 * The kernel is written against the narrow `KernelStore` interface so it runs
 * identically on Cloudflare KV (production) and on an in-memory map (tests,
 * `wrangler dev` without bindings, and local CI). Both implementations provide
 * the same ordering guarantees for listings: newest record first.
 */

import type { KernelEvent, ProcessRecord } from '../core/types.js';
import { KernelError } from '../core/errors.js';

export interface ListOptions {
  limit?: number;
  /** Filter by process state. */
  state?: string;
  /** Filter by owning principal. */
  owner?: string;
}

export interface KernelStore {
  putProcess(record: ProcessRecord): Promise<void>;
  getProcess(id: string): Promise<ProcessRecord | null>;
  listProcesses(options?: ListOptions): Promise<ProcessRecord[]>;
  deleteProcess(id: string): Promise<boolean>;
  appendEvent(event: KernelEvent): Promise<void>;
  listEvents(limit?: number): Promise<KernelEvent[]>;
}

const PROCESS_PREFIX = 'proc:';
const EVENT_PREFIX = 'evt:';
const MAX_LIMIT = 200;
const EVENT_RETENTION = 500;

function clampLimit(limit: number | undefined, fallback: number): number {
  if (limit === undefined) return fallback;
  if (!Number.isInteger(limit) || limit < 1) {
    throw KernelError.badRequest('limit must be a positive integer', { limit });
  }
  return Math.min(limit, MAX_LIMIT);
}

function matches(record: ProcessRecord, options: ListOptions): boolean {
  if (options.state && record.state !== options.state) return false;
  if (options.owner && record.owner !== options.owner) return false;
  return true;
}

/** Descending sort by creation time, tie-broken by id for determinism. */
function byNewest(a: ProcessRecord, b: ProcessRecord): number {
  if (a.createdAt === b.createdAt) return a.id < b.id ? 1 : -1;
  return a.createdAt < b.createdAt ? 1 : -1;
}

export class MemoryStore implements KernelStore {
  private readonly processes = new Map<string, ProcessRecord>();
  private events: KernelEvent[] = [];

  async putProcess(record: ProcessRecord): Promise<void> {
    this.processes.set(record.id, { ...record });
  }

  async getProcess(id: string): Promise<ProcessRecord | null> {
    const found = this.processes.get(id);
    return found ? { ...found } : null;
  }

  async listProcesses(options: ListOptions = {}): Promise<ProcessRecord[]> {
    const limit = clampLimit(options.limit, 50);
    return [...this.processes.values()]
      .filter((r) => matches(r, options))
      .sort(byNewest)
      .slice(0, limit)
      .map((r) => ({ ...r }));
  }

  async deleteProcess(id: string): Promise<boolean> {
    return this.processes.delete(id);
  }

  async appendEvent(event: KernelEvent): Promise<void> {
    this.events.unshift({ ...event });
    if (this.events.length > EVENT_RETENTION) {
      this.events = this.events.slice(0, EVENT_RETENTION);
    }
  }

  async listEvents(limit?: number): Promise<KernelEvent[]> {
    return this.events.slice(0, clampLimit(limit, 50)).map((e) => ({ ...e }));
  }
}

export class KvStore implements KernelStore {
  constructor(private readonly kv: KVNamespace) {}

  async putProcess(record: ProcessRecord): Promise<void> {
    try {
      await this.kv.put(PROCESS_PREFIX + record.id, JSON.stringify(record), {
        metadata: { state: record.state, owner: record.owner, createdAt: record.createdAt },
      });
    } catch (err) {
      throw new KernelError('E_STORAGE', 'Failed to persist process record', { cause: err });
    }
  }

  async getProcess(id: string): Promise<ProcessRecord | null> {
    try {
      return await this.kv.get<ProcessRecord>(PROCESS_PREFIX + id, 'json');
    } catch (err) {
      throw new KernelError('E_STORAGE', 'Failed to read process record', { cause: err });
    }
  }

  async listProcesses(options: ListOptions = {}): Promise<ProcessRecord[]> {
    const limit = clampLimit(options.limit, 50);
    try {
      // KV list is lexicographic on key; process ids embed a sortable timestamp,
      // so we over-fetch, hydrate, filter and then sort newest-first.
      const listed = await this.kv.list({ prefix: PROCESS_PREFIX, limit: MAX_LIMIT });
      const records = await Promise.all(
        listed.keys.map((k) => this.kv.get<ProcessRecord>(k.name, 'json')),
      );
      return records
        .filter((r): r is ProcessRecord => r !== null)
        .filter((r) => matches(r, options))
        .sort(byNewest)
        .slice(0, limit);
    } catch (err) {
      if (err instanceof KernelError) throw err;
      throw new KernelError('E_STORAGE', 'Failed to list process records', { cause: err });
    }
  }

  async deleteProcess(id: string): Promise<boolean> {
    const existing = await this.getProcess(id);
    if (!existing) return false;
    await this.kv.delete(PROCESS_PREFIX + id);
    return true;
  }

  async appendEvent(event: KernelEvent): Promise<void> {
    try {
      // Events expire on their own so the namespace never grows unbounded.
      await this.kv.put(EVENT_PREFIX + event.id, JSON.stringify(event), {
        expirationTtl: 60 * 60 * 24 * 7,
      });
    } catch (err) {
      throw new KernelError('E_STORAGE', 'Failed to append kernel event', { cause: err });
    }
  }

  async listEvents(limit?: number): Promise<KernelEvent[]> {
    const max = clampLimit(limit, 50);
    try {
      const listed = await this.kv.list({ prefix: EVENT_PREFIX, limit: MAX_LIMIT });
      const events = await Promise.all(
        listed.keys.map((k) => this.kv.get<KernelEvent>(k.name, 'json')),
      );
      return events
        .filter((e): e is KernelEvent => e !== null)
        .sort((a, b) => (a.at === b.at ? (a.id < b.id ? 1 : -1) : a.at < b.at ? 1 : -1))
        .slice(0, max);
    } catch (err) {
      if (err instanceof KernelError) throw err;
      throw new KernelError('E_STORAGE', 'Failed to list kernel events', { cause: err });
    }
  }
}

/**
 * Isolate-scoped fallback store. Holding it at module scope means that when no
 * KV binding is configured, state still survives across requests handled by the
 * same Worker isolate instead of resetting on every invocation.
 */
let fallbackStore: MemoryStore | null = null;

/** Chooses the KV-backed store when a binding exists, else the memory store. */
export function createStore(kv: KVNamespace | undefined): KernelStore {
  if (kv) return new KvStore(kv);
  fallbackStore ??= new MemoryStore();
  return fallbackStore;
}

/** Test helper: drops the isolate-scoped fallback store. */
export function resetFallbackStore(): void {
  fallbackStore = null;
}
