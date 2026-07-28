/**
 * Kernel event bus.
 *
 * Every state transition in the kernel emits an event. Events are persisted for
 * audit and fanned out to in-process subscribers (metrics, future streaming
 * endpoints). Subscriber faults are isolated: a throwing subscriber can never
 * break a syscall.
 */

import type { KernelEvent } from '../core/types.js';
import type { KernelStore } from '../storage/store.js';
import { newEventId } from '../core/ids.js';

export type EventSubscriber = (event: KernelEvent) => void;

export class EventBus {
  private readonly subscribers = new Set<EventSubscriber>();

  constructor(private readonly store: KernelStore) {}

  subscribe(subscriber: EventSubscriber): () => void {
    this.subscribers.add(subscriber);
    return () => this.subscribers.delete(subscriber);
  }

  async emit(
    type: string,
    options: { processId?: string | null; actor?: string; data?: Record<string, unknown> } = {},
  ): Promise<KernelEvent> {
    const event: KernelEvent = {
      id: newEventId(),
      at: new Date().toISOString(),
      type,
      processId: options.processId ?? null,
      actor: options.actor ?? 'kernel',
      data: options.data ?? {},
    };

    for (const subscriber of this.subscribers) {
      try {
        subscriber(event);
      } catch {
        // A faulty subscriber must never destabilise the kernel.
      }
    }

    try {
      await this.store.appendEvent(event);
    } catch {
      // Audit persistence is best-effort; losing an event must not fail the syscall.
    }

    return event;
  }

  list(limit?: number): Promise<KernelEvent[]> {
    return this.store.listEvents(limit);
  }
}
