export interface IoClock {
  readonly mode: 'monotonic' | 'virtual';
  nowMs(): number;
}

export interface VirtualClock extends IoClock {
  readonly mode: 'virtual';
  advance(ms: number): number;
  reset(ms?: number): void;
}

export function createMonotonicClock(): IoClock {
  return {
    mode: 'monotonic',
    nowMs(): number {
      return performance.now();
    },
  };
}

export function createVirtualClock(initialMs = 0): VirtualClock {
  if (!Number.isFinite(initialMs) || initialMs < 0) {
    throw new RangeError(`initialMs must be a finite non-negative number, got ${initialMs}`);
  }
  let currentMs = initialMs;

  return {
    mode: 'virtual',
    nowMs(): number {
      return currentMs;
    },
    advance(ms: number): number {
      if (!Number.isFinite(ms) || ms < 0) {
        throw new RangeError(`advance(ms) must be a finite non-negative number, got ${ms}`);
      }
      currentMs += ms;
      return currentMs;
    },
    reset(ms = 0): void {
      if (!Number.isFinite(ms) || ms < 0) {
        throw new RangeError(`reset(ms) must be a finite non-negative number, got ${ms}`);
      }
      currentMs = ms;
    },
  };
}

export function isVirtualClock(clock: IoClock): clock is VirtualClock {
  return (
    clock.mode === 'virtual' &&
    typeof (clock as Partial<VirtualClock>).advance === 'function'
  );
}
