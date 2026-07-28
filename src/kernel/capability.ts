/**
 * Capability model.
 *
 * A capability is the only way a process can affect the outside world — the
 * kernel equivalent of a syscall. Capabilities are registered up front with a
 * declared input schema and a required permission, so authorisation and
 * validation happen uniformly in the kernel rather than inside each handler.
 */

import type { ObjectSchema } from '../core/validate.js';
import { KernelError } from '../core/errors.js';

/** Permission tiers. `public` needs no credentials; `privileged` needs an API key. */
export type Permission = 'public' | 'privileged';

export interface CapabilityContext {
  /** Identifier of the process executing this capability. */
  processId: string;
  /** Principal that owns the process. */
  owner: string;
  /** Whether the owning principal presented valid privileged credentials. */
  privileged: boolean;
  /** Deadline as an epoch-millis timestamp; handlers should respect it. */
  deadline: number;
  /** Aborted when the deadline elapses or the process is cancelled. */
  signal: AbortSignal;
  /** Structured logger scoped to the process. */
  log: (message: string, data?: Record<string, unknown>) => void;
}

export type CapabilityHandler = (
  input: Record<string, unknown>,
  ctx: CapabilityContext,
) => Promise<unknown>;

export interface Capability {
  /** Stable dotted name, e.g. `text.summarize`. */
  name: string;
  version: string;
  description: string;
  permission: Permission;
  /** Input contract enforced before scheduling. */
  input: ObjectSchema;
  /** Soft execution budget in milliseconds. */
  timeoutMs: number;
  handler: CapabilityHandler;
}

export interface CapabilityDescriptor {
  name: string;
  version: string;
  description: string;
  permission: Permission;
  timeoutMs: number;
  input: ObjectSchema;
}

const NAME_PATTERN = /^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)+$/;

export class CapabilityRegistry {
  private readonly capabilities = new Map<string, Capability>();

  register(capability: Capability): this {
    if (!NAME_PATTERN.test(capability.name)) {
      throw KernelError.internal(
        `Invalid capability name "${capability.name}"; expected dotted lowercase segments`,
      );
    }
    if (this.capabilities.has(capability.name)) {
      throw new KernelError('E_CONFLICT', `Capability "${capability.name}" is already registered`);
    }
    if (capability.timeoutMs <= 0) {
      throw KernelError.internal(`Capability "${capability.name}" needs a positive timeoutMs`);
    }
    this.capabilities.set(capability.name, capability);
    return this;
  }

  registerAll(capabilities: readonly Capability[]): this {
    for (const capability of capabilities) this.register(capability);
    return this;
  }

  has(name: string): boolean {
    return this.capabilities.has(name);
  }

  /** Returns the capability or throws `E_CAPABILITY_UNKNOWN`. */
  get(name: string): Capability {
    const found = this.capabilities.get(name);
    if (!found) {
      throw new KernelError('E_CAPABILITY_UNKNOWN', `Unknown capability "${name}"`, {
        details: { capability: name, available: this.names() },
      });
    }
    return found;
  }

  names(): string[] {
    return [...this.capabilities.keys()].sort();
  }

  list(): CapabilityDescriptor[] {
    return this.names().map((name) => {
      const c = this.capabilities.get(name) as Capability;
      return {
        name: c.name,
        version: c.version,
        description: c.description,
        permission: c.permission,
        timeoutMs: c.timeoutMs,
        input: c.input,
      };
    });
  }

  get size(): number {
    return this.capabilities.size;
  }
}
