/**
 * @file src/addon-binding.mts
 * @brief Capability-gated binding for the optional native `stealify-b8g.node`
 *        addon with `SharedArrayBuffer` ring fallback and minimal Node shell shim.
 *
 * Node is treated strictly as an input shell: every binding call checks
 * `allowedCapabilities` before delegating to the native addon or the
 * `createArenaLoop()` ring.
 */

import {
  createArenaLoop,
  type ArenaLoop,
  type ArenaLoopStats,
  type CommitMode,
  type CqEntry,
  type SqOp,
} from './arena-loop.mts';
import { createMonotonicClock, type IoClock } from './clock.mts';

/** Matches `STEALIFY_B8G_ABI_MAGIC_V1` in `src/stealify_b8g_abi.h` ('B8G1'). */
export const STEALIFY_B8G_ABI_MAGIC_V1 = 0x31473842;

const MODULE_KERNEL = 0x0001;
const OP_TIMER = 0x0001;

export const UV_CAPABILITIES = [
  'timers',
  'fs',
  'net',
  'pipes',
  'process',
  'clock',
  'arena',
] as const;

export type UvCapability = (typeof UV_CAPABILITIES)[number];

export type StealifyBackendKind = 'native-addon' | 'sab-ring';

export class CapabilityDeniedError extends Error {
  readonly capability: UvCapability;
  readonly operation: string;

  constructor(capability: UvCapability, operation: string, message?: string) {
    super(
      message ??
        `Capability '${capability}' is denied for operation '${operation}'`,
    );
    this.name = 'CapabilityDeniedError';
    this.capability = capability;
    this.operation = operation;
  }
}

/**
 * Contract implemented by the optional native `stealify-b8g.node` addon.
 */
export interface StealifyNativeAddon {
  readonly abiMagic: number;
  submit(op: SqOp): bigint;
  drain(): CqEntry[];
  close(): void;
}

export interface StealifyB8gBindingOptions {
  allowedCapabilities: readonly UvCapability[];
  addon?: StealifyNativeAddon;
  clock?: IoClock;
  commitMode?: CommitMode;
}

export interface StealifyB8gBindingStats extends ArenaLoopStats {
  backendKind: StealifyBackendKind;
}

export interface StealifyB8gBinding {
  readonly backendKind: StealifyBackendKind;
  hasCapability(cap: UvCapability): boolean;
  nowMs(): number;
  submit(op: SqOp): bigint;
  setTimer(delayMs: number, userData: bigint, chainId?: string): bigint;
  drainReady(): CqEntry[];
  stats(): StealifyB8gBindingStats;
  close(): void;
}

export interface NodeShellShim {
  setTimeout(cb: () => void, delayMs?: number): number;
  clearTimeout(id: number): void;
  now(): number;
  flush(): number;
}

export function createStealifyB8gBinding(
  options: StealifyB8gBindingOptions,
): StealifyB8gBinding {
  const allowed = new Set<UvCapability>(options.allowedCapabilities);
  const clock: IoClock = options.clock ?? createMonotonicClock();
  const commitMode: CommitMode = options.commitMode ?? 'realtime-ooo';
  const addon = options.addon;

  if (addon !== undefined && addon.abiMagic !== STEALIFY_B8G_ABI_MAGIC_V1) {
    throw new Error(
      `Invalid stealify-b8g addon ABI magic: expected 0x${STEALIFY_B8G_ABI_MAGIC_V1.toString(16)}, got 0x${(addon.abiMagic >>> 0).toString(16)}`,
    );
  }

  const backendKind: StealifyBackendKind =
    addon !== undefined ? 'native-addon' : 'sab-ring';

  const loop: ArenaLoop | undefined =
    addon === undefined ? createArenaLoop({ clock, commitMode }) : undefined;

  let nativeSubmitted = 0;
  let nativeCompleted = 0;
  let nativeClosed = false;

  function hasCapability(cap: UvCapability): boolean {
    return allowed.has(cap);
  }

  function requireCapability(cap: UvCapability, operation: string): void {
    if (!allowed.has(cap)) {
      throw new CapabilityDeniedError(cap, operation);
    }
  }

  function nowMs(): number {
    requireCapability('clock', 'nowMs');
    return clock.nowMs();
  }

  function submitInternal(op: SqOp): bigint {
    if (addon !== undefined) {
      const seq = addon.submit(op);
      nativeSubmitted++;
      return seq;
    }
    return loop!.submit(op);
  }

  function submit(op: SqOp): bigint {
    requireCapability('arena', 'submit');
    return submitInternal(op);
  }

  function setTimer(delayMs: number, userData: bigint, chainId?: string): bigint {
    requireCapability('timers', 'setTimer');
    if (addon !== undefined) {
      const op: SqOp = {
        moduleId: MODULE_KERNEL,
        op: OP_TIMER,
        arg0: Math.trunc(delayMs),
        userData,
        delayMs,
        chainId,
      };
      const seq = addon.submit(op);
      nativeSubmitted++;
      return seq;
    }
    return loop!.submitTimer(delayMs, userData, chainId);
  }

  function drainReady(): CqEntry[] {
    if (!allowed.has('arena') && !allowed.has('timers')) {
      throw new CapabilityDeniedError('arena', 'drainReady');
    }
    if (addon !== undefined) {
      const entries = addon.drain();
      nativeCompleted += entries.length;
      return entries;
    }
    return loop!.drainReady();
  }

  function stats(): StealifyB8gBindingStats {
    if (addon !== undefined) {
      return {
        submitted: nativeSubmitted,
        completed: nativeCompleted,
        pending: Math.max(0, nativeSubmitted - nativeCompleted),
        ringBytes: 0,
        commitMode,
        clockMode: clock.mode,
        backendKind,
      };
    }
    return {
      ...loop!.stats(),
      backendKind,
    };
  }

  function close(): void {
    if (addon !== undefined && !nativeClosed) {
      nativeClosed = true;
      addon.close();
    }
  }

  return {
    backendKind,
    hasCapability,
    nowMs,
    submit,
    setTimer,
    drainReady,
    stats,
    close,
  };
}

/**
 * Minimal Node-like timer/clock shell routed strictly through `binding`.
 * Throws `CapabilityDeniedError` if required capabilities are not granted.
 */
export function createNodeShellShim(binding: StealifyB8gBinding): NodeShellShim {
  const callbacks = new Map<bigint, () => void>();
  let nextId = 1;

  function assertTimers(operation: string): void {
    if (!binding.hasCapability('timers')) {
      throw new CapabilityDeniedError('timers', operation);
    }
  }

  function setTimeoutShim(cb: () => void, delayMs = 0): number {
    assertTimers('setTimeout');
    const id = nextId++;
    const userData = BigInt(id);
    callbacks.set(userData, cb);
    binding.setTimer(delayMs, userData);
    return id;
  }

  function clearTimeoutShim(id: number): void {
    assertTimers('clearTimeout');
    callbacks.delete(BigInt(id));
  }

  function now(): number {
    return binding.nowMs();
  }

  function flush(): number {
    const entries = binding.drainReady();
    let fired = 0;
    for (let i = 0; i < entries.length; i++) {
      const userData = entries[i].userData;
      const cb = callbacks.get(userData);
      if (cb !== undefined) {
        callbacks.delete(userData);
        cb();
        fired++;
      }
    }
    return fired;
  }

  return {
    setTimeout: setTimeoutShim,
    clearTimeout: clearTimeoutShim,
    now,
    flush,
  };
}
