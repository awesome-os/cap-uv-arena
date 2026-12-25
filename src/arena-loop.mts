import {
  createMonotonicClock,
  isVirtualClock,
  type IoClock,
} from './clock.mts';

export const SQ_ENTRY_BYTES = 64;
export const CQ_ENTRY_BYTES = 32;
export const RING_HEADER_BYTES = 64;

const DEFAULT_RING_SLOTS = 256;
const DEFAULT_MAX_TICKS = 10_000;

const HDR_SQ_HEAD = 0;
const HDR_SQ_TAIL = 1;
const HDR_CQ_HEAD = 2;
const HDR_CQ_TAIL = 3;
const HDR_RING_SLOTS = 4;
const HDR_SQ_MASK = 5;
const HDR_SQ_OFFSET = 6;
const HDR_CQ_OFFSET = 7;

const OP_TIMER = 0x0001;
const MODULE_KERNEL = 0x0001;

const SQ_FLAG_LINK_NEXT = 1 << 0;

export type CommitMode = 'realtime-ooo' | 'deterministic-ordered';

export interface SqOp {
  moduleId: number;
  op: number;
  handle?: number;
  arg0?: bigint | number;
  arg1?: bigint | number;
  userData: bigint;
  delayMs?: number;
  chainId?: string;
  linkNext?: boolean;
  payload?: unknown;
}

export interface CqEntry {
  userData: bigint;
  result: number;
  completedAtMs: number;
  submitSeq: bigint;
  chainId?: string;
  payload?: unknown;
}

export interface ArenaLoopOptions {
  clock?: IoClock;
  commitMode?: CommitMode;
  ringSlots?: number;
}

export interface ArenaLoopStats {
  submitted: number;
  completed: number;
  pending: number;
  ringBytes: number;
  commitMode: CommitMode;
  clockMode: IoClock['mode'];
}

export interface ArenaLoop {
  readonly buffer: SharedArrayBuffer;
  readonly ringSlots: number;
  readonly sqOffset: number;
  readonly cqOffset: number;
  submit(op: SqOp): bigint;
  submitTimer(delayMs: number, userData: bigint, chainId?: string): bigint;
  drainReady(): CqEntry[];
  runUntilIdle(maxTicks?: number): CqEntry[];
  stats(): ArenaLoopStats;
}

interface PendingOp {
  submitSeq: bigint;
  op: SqOp;
  delayMs: number;
  startedAtMs: number;
  dueAtMs: number;
  chainId: string | undefined;
  linkNext: boolean;
  active: boolean;
}

function assertPowerOfTwo(n: number): void {
  if (!Number.isInteger(n) || n < 2 || (n & (n - 1)) !== 0) {
    throw new RangeError(`ringSlots must be a power of 2 >= 2, got ${n}`);
  }
}

function toBigInt64(value: bigint | number | undefined): bigint {
  if (value === undefined) return 0n;
  return typeof value === 'bigint' ? value : BigInt(Math.trunc(value));
}

function compareDeterministic(a: CqEntry, b: CqEntry): number {
  if (a.completedAtMs !== b.completedAtMs) {
    return a.completedAtMs - b.completedAtMs;
  }
  return a.submitSeq < b.submitSeq ? -1 : a.submitSeq > b.submitSeq ? 1 : 0;
}

export function createArenaLoop(options: ArenaLoopOptions = {}): ArenaLoop {
  const clock = options.clock ?? createMonotonicClock();
  const commitMode: CommitMode = options.commitMode ?? 'realtime-ooo';
  const ringSlots = options.ringSlots ?? DEFAULT_RING_SLOTS;
  assertPowerOfTwo(ringSlots);

  const ringMask = ringSlots - 1;
  const sqOffset = RING_HEADER_BYTES;
  const cqOffset = RING_HEADER_BYTES + ringSlots * SQ_ENTRY_BYTES;
  const ringBytes = RING_HEADER_BYTES + ringSlots * (SQ_ENTRY_BYTES + CQ_ENTRY_BYTES);

  const buffer = new SharedArrayBuffer(ringBytes);
  const header = new Int32Array(buffer, 0, RING_HEADER_BYTES / 4);
  const view = new DataView(buffer);

  Atomics.store(header, HDR_SQ_HEAD, 0);
  Atomics.store(header, HDR_SQ_TAIL, 0);
  Atomics.store(header, HDR_CQ_HEAD, 0);
  Atomics.store(header, HDR_CQ_TAIL, 0);
  Atomics.store(header, HDR_RING_SLOTS, ringSlots);
  Atomics.store(header, HDR_SQ_MASK, ringMask);
  Atomics.store(header, HDR_SQ_OFFSET, sqOffset);
  Atomics.store(header, HDR_CQ_OFFSET, cqOffset);

  let nextSubmitSeq = 1n;
  let submittedCount = 0;
  let completedCount = 0;

  const activeOps: PendingOp[] = [];
  // Tracks the linked queue for each chainId. The head (index 0) is the
  // currently active op holding the link; subsequent entries wait in order.
  const linkedChains = new Map<string, PendingOp[]>();

  function writeSqSlot(slotIndex: number, op: SqOp, submitSeq: bigint, delayMs: number): void {
    const base = sqOffset + slotIndex * SQ_ENTRY_BYTES;
    view.setUint16(base + 0, op.moduleId & 0xffff, true);
    view.setUint16(base + 2, op.op & 0xffff, true);
    view.setUint32(base + 4, op.linkNext ? SQ_FLAG_LINK_NEXT : 0, true);
    view.setUint32(base + 8, (op.handle ?? 0) >>> 0, true);
    view.setUint32(base + 12, 0, true);
    view.setBigInt64(base + 16, toBigInt64(op.arg0), true);
    view.setBigInt64(base + 24, toBigInt64(op.arg1), true);
    view.setBigUint64(base + 32, BigInt.asUintN(64, op.userData), true);
    view.setBigUint64(base + 40, BigInt.asUintN(64, submitSeq), true);
    view.setFloat64(base + 48, delayMs, true);
    view.setFloat64(base + 56, 0, true);
  }

  function writeCqSlot(slotIndex: number, entry: CqEntry): void {
    const base = cqOffset + slotIndex * CQ_ENTRY_BYTES;
    view.setBigUint64(base + 0, BigInt.asUintN(64, entry.userData), true);
    view.setInt32(base + 8, entry.result | 0, true);
    view.setUint32(base + 12, 0, true);
    view.setFloat64(base + 16, entry.completedAtMs, true);
    view.setBigUint64(base + 24, BigInt.asUintN(64, entry.submitSeq), true);
  }

  function submit(op: SqOp): bigint {
    const rawDelay = op.delayMs ?? 0;
    if (!Number.isFinite(rawDelay) || rawDelay < 0) {
      throw new RangeError(`delayMs must be a finite non-negative number, got ${rawDelay}`);
    }

    const submitSeq = nextSubmitSeq++;
    const now = clock.nowMs();

    const sqTail = Atomics.load(header, HDR_SQ_TAIL);
    writeSqSlot(sqTail & ringMask, op, submitSeq, rawDelay);
    Atomics.store(header, HDR_SQ_TAIL, (sqTail + 1) | 0);
    // Mark consumed into the proactor scheduler.
    const sqHead = Atomics.load(header, HDR_SQ_HEAD);
    Atomics.store(header, HDR_SQ_HEAD, (sqHead + 1) | 0);

    const entry: PendingOp = {
      submitSeq,
      op,
      delayMs: rawDelay,
      startedAtMs: now,
      dueAtMs: now + rawDelay,
      chainId: op.chainId,
      linkNext: Boolean(op.linkNext),
      active: true,
    };

    if (entry.chainId !== undefined) {
      const chain = linkedChains.get(entry.chainId);
      if (chain && chain.length > 0) {
        // Queue behind the active linked tail so ops execute strictly in order.
        const prev = chain[chain.length - 1];
        if (prev.linkNext) {
          entry.active = false;
          chain.push(entry);
          submittedCount++;
          return submitSeq;
        }
      }
      if (entry.linkNext) {
        if (chain) {
          chain.push(entry);
        } else {
          linkedChains.set(entry.chainId, [entry]);
        }
      }
    }

    activeOps.push(entry);
    submittedCount++;
    return submitSeq;
  }

  function submitTimer(delayMs: number, userData: bigint, chainId?: string): bigint {
    const op: SqOp = {
      moduleId: MODULE_KERNEL,
      op: OP_TIMER,
      arg0: Math.trunc(delayMs),
      userData,
      delayMs,
      chainId,
    };
    return submit(op);
  }

  function countPending(): number {
    let blocked = 0;
    for (const chain of linkedChains.values()) {
      for (let i = 1; i < chain.length; i++) {
        if (!chain[i].active) blocked++;
      }
    }
    return activeOps.length + blocked;
  }

  function toCqEntry(pending: PendingOp): CqEntry {
    const entry: CqEntry = {
      userData: pending.op.userData,
      result: 0,
      completedAtMs: pending.dueAtMs,
      submitSeq: pending.submitSeq,
    };
    if (pending.chainId !== undefined) {
      entry.chainId = pending.chainId;
    }
    if (pending.op.payload !== undefined) {
      entry.payload = pending.op.payload;
    }
    return entry;
  }

  function publishCq(entries: CqEntry[]): void {
    let cqTail = Atomics.load(header, HDR_CQ_TAIL);
    for (const entry of entries) {
      writeCqSlot(cqTail & ringMask, entry);
      cqTail = (cqTail + 1) | 0;
    }
    Atomics.store(header, HDR_CQ_TAIL, cqTail);
    Atomics.store(header, HDR_CQ_HEAD, cqTail);
    completedCount += entries.length;
  }

  function drainReady(): CqEntry[] {
    const now = clock.nowMs();
    const ready: CqEntry[] = [];

    // Repeatedly harvest due active ops so 0ms linked successors can complete
    // within the same drain pass while preserving strict chain order.
    let progressed = true;
    while (progressed) {
      progressed = false;
      const stillActive: PendingOp[] = [];
      const justCompleted: PendingOp[] = [];

      for (let i = 0; i < activeOps.length; i++) {
        const pending = activeOps[i];
        if (pending.dueAtMs <= now) {
          justCompleted.push(pending);
        } else {
          stillActive.push(pending);
        }
      }

      if (justCompleted.length === 0) {
        break;
      }

      progressed = true;
      activeOps.length = 0;
      for (let i = 0; i < stillActive.length; i++) {
        activeOps.push(stillActive[i]);
      }

      // Sort completed batch by (dueAtMs, submitSeq) so fastest completions
      // always surface first with deterministic tie-breaking.
      justCompleted.sort((a, b) => {
        if (a.dueAtMs !== b.dueAtMs) return a.dueAtMs - b.dueAtMs;
        return a.submitSeq < b.submitSeq ? -1 : a.submitSeq > b.submitSeq ? 1 : 0;
      });

      for (let i = 0; i < justCompleted.length; i++) {
        const done = justCompleted[i];
        ready.push(toCqEntry(done));

        if (done.chainId !== undefined) {
          const chain = linkedChains.get(done.chainId);
          if (chain && chain[0] === done) {
            chain.shift();
            if (chain.length > 0) {
              const next = chain[0];
              next.active = true;
              next.startedAtMs = done.dueAtMs;
              next.dueAtMs = done.dueAtMs + next.delayMs;
              activeOps.push(next);
            } else {
              linkedChains.delete(done.chainId);
            }
          }
        }
      }
    }

    if (ready.length === 0) {
      return [];
    }

    if (commitMode === 'deterministic-ordered') {
      ready.sort(compareDeterministic);
    }

    publishCq(ready);
    return ready;
  }

  function runUntilIdle(maxTicks = DEFAULT_MAX_TICKS): CqEntry[] {
    const all: CqEntry[] = [];
    let ticks = 0;

    while (ticks < maxTicks) {
      const batch = drainReady();
      if (batch.length > 0) {
        for (let i = 0; i < batch.length; i++) {
          all.push(batch[i]);
        }
      }

      if (countPending() === 0) {
        break;
      }

      if (!isVirtualClock(clock)) {
        // Without a virtual clock, do not busy-spin waiting for wall-clock time.
        break;
      }

      let minDue = Infinity;
      for (let i = 0; i < activeOps.length; i++) {
        if (activeOps[i].dueAtMs < minDue) {
          minDue = activeOps[i].dueAtMs;
        }
      }

      if (!Number.isFinite(minDue)) {
        break;
      }

      const now = clock.nowMs();
      if (minDue > now) {
        clock.advance(minDue - now);
      }

      ticks++;
    }

    return all;
  }

  function stats(): ArenaLoopStats {
    return {
      submitted: submittedCount,
      completed: completedCount,
      pending: countPending(),
      ringBytes,
      commitMode,
      clockMode: clock.mode,
    };
  }

  return {
    buffer,
    ringSlots,
    sqOffset,
    cqOffset,
    submit,
    submitTimer,
    drainReady,
    runUntilIdle,
    stats,
  };
}
