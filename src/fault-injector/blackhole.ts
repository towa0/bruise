import type { HttpRequestEvent } from '@mswjs/interceptors';
import { RequestController } from '@mswjs/interceptors';
import http from 'node:http';
import { realNow, type AbortKind, type DeadlineMechanism } from '../core/index.js';
import { metadataFor, socketTimeoutFor, type CallMetadata } from './call-capture.js';

export class BlackHoleReleased extends Error {
  override readonly name = 'BruiseBlackHoleReleased';

  constructor() {
    super('bruise released a black-holed request');
  }
}

const MAX_CAUSE_DEPTH = 5;

export function isSentinel(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (current instanceof BlackHoleReleased) return true;
    if (!(current instanceof Error)) return false;
    current = current.cause;
  }
  return false;
}

export interface RequestObservation {
  readonly method: string;
  readonly url: string;
  readonly initiator: unknown;
  readonly path: 'fetch' | 'http' | 'unknown';
  readonly stack: string | null;
  readonly metadata: CallMetadata | null;
  readonly signalAttached: boolean | null;
  readonly signalDeadlineMs: number | null;
  readonly socketTimeoutMs: number | null;
  readonly outcome: 'pending' | 'aborted' | 'released';
  readonly firedMechanism: DeadlineMechanism | null;
  readonly abortKind: AbortKind | null;
  readonly rawError: unknown;
  /** Errors an http request emitted after it was held, in order. */
  readonly emittedErrors: readonly unknown[];
}

interface Settlement {
  readonly outcome: 'pending' | 'aborted' | 'released';
  readonly firedMechanism: DeadlineMechanism | null;
  readonly abortKind: AbortKind | null;
  readonly rawError: unknown;
}

const PENDING: Settlement = { outcome: 'pending', firedMechanism: null, abortKind: null, rawError: null };

// A socket timer armed at armedAt cannot fire earlier than this, allowing for millisecond rounding.
const TIMER_ROUNDING_MS = 1;

interface HeldRequest {
  readonly event: Pick<HttpRequestEvent, 'request' | 'controller' | 'initiator'>;
  readonly metadata: CallMetadata | null;
  settlement: Settlement;
  readonly emittedErrors: unknown[];
  readonly settle: () => void;
}

// Wrapped on the instance so the request keeps its own listeners, and an error nobody listens for still throws.
function recordEmittedErrors(request: http.ClientRequest, errors: unknown[]): void {
  const emit = request.emit.bind(request);
  request.emit = ((name: string | symbol, ...args: unknown[]): boolean => {
    if (name === 'error') errors.push(args[0]);
    return emit(name, ...args);
  }) as typeof request.emit;
}

function isTimeoutReason(reason: unknown): boolean {
  return reason instanceof Error && reason.name === 'TimeoutError';
}

function classifyTeardown(held: HeldRequest): Settlement {
  const { initiator } = held.event;
  const signal = held.metadata?.signal ?? null;
  if (signal?.aborted) {
    return {
      outcome: 'aborted',
      firedMechanism: 'signal',
      abortKind: isTimeoutReason(signal.reason) ? 'timeout' : 'abort',
      rawError: signal.reason,
    };
  }
  const rawError = initiator instanceof http.ClientRequest ? initiator.errored : null;
  const socketTimeout = socketTimeoutFor(initiator, held.metadata);
  if (socketTimeout !== null && realNow() - socketTimeout.armedAt >= socketTimeout.ms - TIMER_ROUNDING_MS) {
    return { outcome: 'aborted', firedMechanism: 'socket-timeout', abortKind: 'timeout', rawError };
  }
  const destroyedByCaller = held.metadata !== null && initiator instanceof http.ClientRequest;
  return {
    outcome: 'aborted',
    firedMechanism: destroyedByCaller ? 'manual-destroy' : null,
    abortKind: 'abort',
    rawError,
  };
}

function observe(held: HeldRequest): RequestObservation {
  const { metadata, settlement, event } = held;
  return {
    method: event.request.method,
    url: event.request.url,
    initiator: event.initiator,
    path: metadata?.path ?? 'unknown',
    stack: metadata?.stack ?? null,
    metadata,
    signalAttached: metadata?.signalAttached ?? null,
    signalDeadlineMs: metadata?.signalDeadlineMs ?? null,
    socketTimeoutMs: socketTimeoutFor(event.initiator, metadata)?.ms ?? null,
    ...settlement,
    emittedErrors: [...held.emittedErrors],
  };
}

export class BlackHole {
  readonly #all: HeldRequest[] = [];
  readonly #pending = new Set<HeldRequest>();

  get pendingCount(): number {
    return this.#pending.size;
  }

  get observations(): readonly RequestObservation[] {
    return this.#all.map(observe);
  }

  hold(event: Pick<HttpRequestEvent, 'request' | 'controller' | 'initiator'>): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    const held: HeldRequest = {
      event,
      metadata: metadataFor(event.initiator),
      settlement: PENDING,
      emittedErrors: [],
      settle: () => {
        this.#pending.delete(held);
        resolve();
      },
    };
    if (event.initiator instanceof http.ClientRequest) recordEmittedErrors(event.initiator, held.emittedErrors);
    this.#all.push(held);
    this.#pending.add(held);
    event.request.signal.addEventListener(
      'abort',
      () => {
        if (held.settlement.outcome !== 'pending') return;
        held.settlement = classifyTeardown(held);
        held.settle();
      },
      { once: true },
    );
    return promise;
  }

  release(): number {
    let released = 0;
    for (const held of [...this.#pending]) {
      if (held.event.controller.readyState === RequestController.PENDING) {
        const sentinel = new BlackHoleReleased();
        held.settlement = { outcome: 'released', firedMechanism: null, abortKind: null, rawError: sentinel };
        held.event.controller.errorWith(sentinel);
        released += 1;
      }
      held.settle();
    }
    return released;
  }
}
