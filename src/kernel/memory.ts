/**
 * Kernel memory — the durable data plane of Nexus AI OS.
 *
 * Processes and events record what the kernel *did*; memory records what the
 * kernel *knows*. Entries live in caller-defined namespaces, may carry tags
 * and TTLs, and are searchable with a deterministic lexical scorer.
 *
 * Like the metadata store, the engine sits behind a narrow backend interface
 * with two interchangeable implementations: Cloudflare KV in production and an
 * isolate-local map everywhere else, with identical semantics on both —
 * capacity bounds, TTL enforcement and newest-first listings.
 */

import { KernelError } from '../core/errors.js';
import { newMemoryId } from '../core/ids.js';
import type { EventBus } from './events.js';

/** A single remembered JSON object. */
export interface MemoryEntry {
  id: string;
  namespace: string;
  key: string;
  value: Record<string, unknown>;
  tags: string[];
  owner: string;
  createdAt: string;
  updatedAt: string;
  /** ISO timestamp after which the entry is considered gone, or null. */
  expiresAt: string | null;
}

export interface PutMemoryOptions {
  namespace: string;
  key: string;
  value: Record<string, unknown>;
  tags?: string[];
  /** Time to live in milliseconds; omit for no expiry. */
  ttlMs?: number;
  owner: string;
}

export interface SearchOptions {
  namespace: string;
  query?: string;
  tags?: string[];
  limit?: number;
}

export interface SearchHit {
  entry: MemoryEntry;
  score: number;
}

export interface MemoryEngineOptions {
  /** Maximum live entries per namespace; the least recently updated are evicted. */
  capacityPerNamespace?: number;
  /** Maximum serialized value size in bytes. */
  maxValueBytes?: number;
}

const DEFAULT_CAPACITY = 512;
const DEFAULT_MAX_VALUE_BYTES = 64 * 1024;
const DEFAULT_LIST_LIMIT = 50;
const DEFAULT_SEARCH_LIMIT = 25;
const MAX_LIMIT = 100;

const NAMESPACE_PATTERN = /^[a-z][a-z0-9-]{0,62}$/;
const KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,126}$/;
const TAG_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;

/** Physical storage key; namespaces map onto disjoint KV prefixes. */
export function physicalKey(namespace: string, key: string): string {
  return `mem:${namespace}:${key}`;
}

function validateNamespace(namespace: unknown): string {
  if (typeof namespace !== 'string' || !NAMESPACE_PATTERN.test(namespace)) {
    throw KernelError.badRequest(
      'namespace must start with a lowercase letter and contain only lowercase letters, digits and dashes (max 63 chars)',
      { namespace },
    );
  }
  return namespace;
}

function validateKey(key: unknown): string {
  if (typeof key !== 'string' || !KEY_PATTERN.test(key)) {
    throw KernelError.badRequest(
      'key must start with a letter or digit and contain only letters, digits, dots, underscores and dashes (max 127 chars)',
      { key },
    );
  }
  return key;
}

function validateTags(tags: unknown): string[] {
  if (tags === undefined || tags === null) return [];
  if (!Array.isArray(tags)) {
    throw KernelError.badRequest('tags must be an array of strings', { tags });
  }
  if (tags.length > 8) {
    throw KernelError.badRequest('at most 8 tags per entry', { count: tags.length });
  }
  for (const tag of tags) {
    if (typeof tag !== 'string' || !TAG_PATTERN.test(tag)) {
      throw KernelError.badRequest(
        'each tag must be lowercase letters, digits and dashes, starting with a letter or digit (max 32 chars)',
        { tag },
      );
    }
  }
  return [...new Set(tags as string[])];
}

function clampLimit(limit: number | undefined, fallback: number): number {
  if (limit === undefined) return fallback;
  if (!Number.isInteger(limit) || limit < 1) {
    throw KernelError.badRequest('limit must be a positive integer', { limit });
  }
  return Math.min(limit, MAX_LIMIT);
}

function isExpired(entry: MemoryEntry, now: number): boolean {
  return entry.expiresAt !== null && Date.parse(entry.expiresAt) <= now;
}

/** Splits free text into lowercase alphanumeric tokens. */
export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 0);
}

/** Narrow storage interface the memory engine works against. */
export interface MemoryBackend {
  read(pk: string): Promise<MemoryEntry | null>;
  write(entry: MemoryEntry): Promise<void>;
  remove(pk: string): Promise<boolean>;
  scan(namespace: string): Promise<MemoryEntry[]>;
}

/** Isolate-local backend used in tests and in development without bindings. */
export class LocalMemoryBackend implements MemoryBackend {
  private readonly entries = new Map<string, MemoryEntry>();

  async read(pk: string): Promise<MemoryEntry | null> {
    const found = this.entries.get(pk);
    return found ? { ...found, tags: [...found.tags] } : null;
  }

  async write(entry: MemoryEntry): Promise<void> {
    this.entries.set(physicalKey(entry.namespace, entry.key), { ...entry, tags: [...entry.tags] });
  }

  async remove(pk: string): Promise<boolean> {
    return this.entries.delete(pk);
  }

  async scan(namespace: string): Promise<MemoryEntry[]> {
    const out: MemoryEntry[] = [];
    for (const entry of this.entries.values()) {
      if (entry.namespace === namespace) out.push({ ...entry, tags: [...entry.tags] });
    }
    return out;
  }
}

/** Cloudflare KV backend; namespaces are disjoint key prefixes. */
export class KvMemoryBackend implements MemoryBackend {
  constructor(private readonly kv: KVNamespace) {}

  async read(pk: string): Promise<MemoryEntry | null> {
    try {
      return await this.kv.get<MemoryEntry>(pk, 'json');
    } catch (err) {
      throw new KernelError('E_STORAGE', 'Failed to read memory entry', { cause: err });
    }
  }

  async write(entry: MemoryEntry): Promise<void> {
    try {
      // KV expiry needs >= 60s. Shorter TTLs rely on the engine-level expiry
      // check, which treats the entry as gone even while the blob lingers.
      const ttlMs = entry.expiresAt === null ? null : Date.parse(entry.expiresAt) - Date.now();
      const options: { expirationTtl?: number } = {};
      if (ttlMs !== null && ttlMs >= 60_000) {
        options.expirationTtl = Math.ceil(ttlMs / 1000);
      }
      await this.kv.put(physicalKey(entry.namespace, entry.key), JSON.stringify(entry), options);
    } catch (err) {
      throw new KernelError('E_STORAGE', 'Failed to persist memory entry', { cause: err });
    }
  }

  async remove(pk: string): Promise<boolean> {
    const existing = await this.read(pk);
    if (!existing) return false;
    try {
      await this.kv.delete(pk);
    } catch (err) {
      throw new KernelError('E_STORAGE', 'Failed to delete memory entry', { cause: err });
    }
    return true;
  }

  async scan(namespace: string): Promise<MemoryEntry[]> {
    try {
      const listed = await this.kv.list({ prefix: `mem:${namespace}:`, limit: 1000 });
      const entries = await Promise.all(listed.keys.map((k) => this.kv.get<MemoryEntry>(k.name, 'json')));
      return entries.filter((e): e is MemoryEntry => e !== null);
    } catch (err) {
      if (err instanceof KernelError) throw err;
      throw new KernelError('E_STORAGE', 'Failed to list memory entries', { cause: err });
    }
  }
}

export class MemoryEngine {
  private readonly capacity: number;
  private readonly maxValueBytes: number;

  constructor(
    private readonly backend: MemoryBackend,
    private readonly events: EventBus,
    options: MemoryEngineOptions = {},
  ) {
    this.capacity = options.capacityPerNamespace ?? DEFAULT_CAPACITY;
    this.maxValueBytes = options.maxValueBytes ?? DEFAULT_MAX_VALUE_BYTES;
  }

  /** Upserts an entry; identity (id, createdAt) survives across updates. */
  async put(options: PutMemoryOptions): Promise<MemoryEntry> {
    const namespace = validateNamespace(options.namespace);
    const key = validateKey(options.key);
    const tags = validateTags(options.tags);
    const value = options.value;
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw KernelError.badRequest('value must be a JSON object', { received: Array.isArray(value) ? 'array' : typeof value });
    }
    const serialized = JSON.stringify(value);
    if (serialized.length > this.maxValueBytes) {
      throw KernelError.badRequest(`value exceeds the ${this.maxValueBytes}-byte memory limit`, {
        bytes: serialized.length,
        limit: this.maxValueBytes,
      });
    }
    if (options.ttlMs !== undefined) {
      if (!Number.isInteger(options.ttlMs) || options.ttlMs < 1) {
        throw KernelError.badRequest('ttlMs must be a positive integer', { ttlMs: options.ttlMs });
      }
    }

    const pk = physicalKey(namespace, key);
    const existing = await this.backend.read(pk);
    const nowMs = Date.now();
    const entry: MemoryEntry = {
      id: existing?.id ?? newMemoryId(nowMs),
      namespace,
      key,
      value,
      tags,
      owner: options.owner,
      createdAt: existing?.createdAt ?? new Date(nowMs).toISOString(),
      updatedAt: new Date(nowMs).toISOString(),
      expiresAt: options.ttlMs === undefined ? null : new Date(nowMs + options.ttlMs).toISOString(),
    };
    await this.backend.write(entry);
    await this.enforceCapacity(namespace);
    await this.events.emit('memory.put', {
      actor: options.owner,
      data: { namespace, key, updated: existing !== null },
    });
    return entry;
  }

  /** Reads an entry, treating expired entries as absent (and reaping them). */
  async get(namespace: string, key: string): Promise<MemoryEntry | null> {
    const ns = validateNamespace(namespace);
    const k = validateKey(key);
    const pk = physicalKey(ns, k);
    const entry = await this.backend.read(pk);
    if (!entry) return null;
    if (isExpired(entry, Date.now())) {
      await this.backend.remove(pk);
      return null;
    }
    return entry;
  }

  /** Deletes an entry; returns false when nothing was there. */
  async forget(namespace: string, key: string, actor = 'kernel'): Promise<boolean> {
    const ns = validateNamespace(namespace);
    const k = validateKey(key);
    const removed = await this.backend.remove(physicalKey(ns, k));
    if (removed) {
      await this.events.emit('memory.forget', { actor, data: { namespace: ns, key: k } });
    }
    return removed;
  }

  /** Newest-updated first, expired entries excluded and reaped lazily. */
  async list(namespace: string, limit?: number): Promise<MemoryEntry[]> {
    const ns = validateNamespace(namespace);
    const max = clampLimit(limit, DEFAULT_LIST_LIMIT);
    const live = await this.liveEntries(ns);
    return live.sort(byNewestUpdated).slice(0, max);
  }

  /**
   * Deterministic lexical search. Scoring per query token: key match = 4,
   * tag match = 3, value-content match = 1. With no query, every (tag-filtered)
   * entry matches with score 0. Results sort by score, then recency.
   */
  async search(options: SearchOptions): Promise<SearchHit[]> {
    const ns = validateNamespace(options.namespace);
    const max = clampLimit(options.limit, DEFAULT_SEARCH_LIMIT);
    const query = options.query?.trim() ?? '';
    if (query.length > 200) {
      throw KernelError.badRequest('query must be at most 200 characters', { length: query.length });
    }
    const requiredTags = validateTags(options.tags);
    const tokens = tokenize(query);
    const live = await this.liveEntries(ns);

    const hits: SearchHit[] = [];
    for (const entry of live) {
      if (requiredTags.length > 0 && !requiredTags.every((tag) => entry.tags.includes(tag))) {
        continue;
      }
      let score = 0;
      if (tokens.length > 0) {
        const hayKey = entry.key.toLowerCase();
        const hayValue = JSON.stringify(entry.value).toLowerCase();
        for (const token of tokens) {
          if (hayKey.includes(token)) score += 4;
          if (entry.tags.includes(token)) score += 3;
          if (hayValue.includes(token)) score += 1;
        }
        if (score === 0) continue;
      }
      hits.push({ entry, score });
    }

    hits.sort((a, b) => {
      if (a.score !== b.score) return b.score - a.score;
      return byNewestUpdated(a.entry, b.entry);
    });
    return hits.slice(0, max);
  }

  /** Live (non-expired) entries of a namespace; expired ones are reaped. */
  private async liveEntries(namespace: string): Promise<MemoryEntry[]> {
    const now = Date.now();
    const scanned = await this.backend.scan(namespace);
    const live: MemoryEntry[] = [];
    for (const entry of scanned) {
      if (isExpired(entry, now)) {
        await this.backend.remove(physicalKey(entry.namespace, entry.key));
      } else {
        live.push(entry);
      }
    }
    return live;
  }

  /** Evicts the least recently updated entries beyond the namespace capacity. */
  private async enforceCapacity(namespace: string): Promise<void> {
    const live = await this.liveEntries(namespace);
    if (live.length <= this.capacity) return;
    const sorted = [...live].sort((a, b) =>
      a.updatedAt === b.updatedAt ? (a.id < b.id ? -1 : 1) : a.updatedAt < b.updatedAt ? -1 : 1,
    );
    const excess = sorted.slice(0, live.length - this.capacity);
    for (const entry of excess) {
      await this.backend.remove(physicalKey(entry.namespace, entry.key));
    }
    await this.events.emit('memory.evicted', {
      actor: 'kernel',
      data: { namespace, evicted: excess.length, capacity: this.capacity },
    });
  }
}

function byNewestUpdated(a: MemoryEntry, b: MemoryEntry): number {
  if (a.updatedAt === b.updatedAt) return a.id < b.id ? 1 : -1;
  return a.updatedAt < b.updatedAt ? 1 : -1;
}

/**
 * Isolate-scoped fallback backend. Mirroring the metadata store, holding it at
 * module scope keeps memory across requests within a Worker isolate when no KV
 * binding is configured.
 */
let fallbackBackend: LocalMemoryBackend | null = null;

/** Builds the engine on KV when a binding exists, else on local memory. */
export function createMemoryEngine(
  kv: KVNamespace | undefined,
  events: EventBus,
  options: MemoryEngineOptions = {},
): MemoryEngine {
  if (kv) return new MemoryEngine(new KvMemoryBackend(kv), events, options);
  fallbackBackend ??= new LocalMemoryBackend();
  return new MemoryEngine(fallbackBackend, events, options);
}

/** Test helper: drops the isolate-scoped fallback memory backend. */
export function resetFallbackMemory(): void {
  fallbackBackend = null;
}
