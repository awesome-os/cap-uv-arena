import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CQ_ENTRY_BYTES,
  RING_HEADER_BYTES,
  SQ_ENTRY_BYTES,
  createArenaLoop,
} from '../src/arena-loop.mts';
import { createMonotonicClock, createVirtualClock } from '../src/clock.mts';

test('SharedArrayBuffer ring byte layout matches 64B header / 64B SQ / 32B CQ', () => {
  const ringSlots = 16;
  const loop = createArenaLoop({ clock: createVirtualClock(0), ringSlots });

  assert.equal(RING_HEADER_BYTES, 64);
  assert.equal(SQ_ENTRY_BYTES, 64);
  assert.equal(CQ_ENTRY_BYTES, 32);

  const expectedBytes = RING_HEADER_BYTES + ringSlots * (SQ_ENTRY_BYTES + CQ_ENTRY_BYTES);
  assert.equal(loop.buffer instanceof SharedArrayBuffer, true);
  assert.equal(loop.buffer.byteLength, expectedBytes);
  assert.equal(loop.sqOffset, RING_HEADER_BYTES);
  assert.equal(loop.cqOffset, RING_HEADER_BYTES + ringSlots * SQ_ENTRY_BYTES);

  const header = new Int32Array(loop.buffer, 0, RING_HEADER_BYTES / 4);
  assert.equal(Atomics.load(header, 4), ringSlots);
  assert.equal(Atomics.load(header, 5), ringSlots - 1);
  assert.equal(Atomics.load(header, 6), loop.sqOffset);
  assert.equal(Atomics.load(header, 7), loop.cqOffset);

  const stats = loop.stats();
  assert.equal(stats.ringBytes, expectedBytes);
  assert.equal(stats.clockMode, 'virtual');
  assert.equal(stats.commitMode, 'realtime-ooo');

  loop.submit({ moduleId: 1, op: 2, userData: 99n, delayMs: 0 });
  assert.equal(Atomics.load(header, 1), 1); // sqTail advanced
  assert.equal(Atomics.load(header, 0), 1); // sqHead advanced
  const drained = loop.drainReady();
  assert.equal(drained.length, 1);
  assert.equal(Atomics.load(header, 3), 1); // cqTail advanced
  assert.equal(Atomics.load(header, 2), 1); // cqHead advanced
});

test('realtime-ooo delivers a fast op (5ms) before a slow op (50ms) submitted earlier', () => {
  const clock = createVirtualClock(0);
  const loop = createArenaLoop({ clock, commitMode: 'realtime-ooo' });

  const slowSeq = loop.submit({ moduleId: 1, op: 10, userData: 1n, delayMs: 50, payload: 'slow' });
  const fastSeq = loop.submit({ moduleId: 1, op: 11, userData: 2n, delayMs: 5, payload: 'fast' });

  assert.equal(slowSeq, 1n);
  assert.equal(fastSeq, 2n);

  clock.advance(5);
  const first = loop.drainReady();
  assert.equal(first.length, 1);
  assert.equal(first[0].userData, 2n);
  assert.equal(first[0].payload, 'fast');
  assert.equal(first[0].completedAtMs, 5);
  assert.equal(loop.stats().pending, 1);

  clock.advance(45);
  const second = loop.drainReady();
  assert.equal(second.length, 1);
  assert.equal(second[0].userData, 1n);
  assert.equal(second[0].payload, 'slow');
  assert.equal(second[0].completedAtMs, 50);
  assert.equal(loop.stats().pending, 0);
});

test('deterministic-ordered commits in (completedAtMs, submitSeq) order', () => {
  const clock = createVirtualClock(0);
  const loop = createArenaLoop({ clock, commitMode: 'deterministic-ordered' });

  loop.submit({ moduleId: 2, op: 1, userData: 101n, delayMs: 20 }); // seq 1, due 20
  loop.submit({ moduleId: 2, op: 1, userData: 102n, delayMs: 10 }); // seq 2, due 10
  loop.submit({ moduleId: 2, op: 1, userData: 103n, delayMs: 10 }); // seq 3, due 10
  loop.submit({ moduleId: 2, op: 1, userData: 104n, delayMs: 5 });  // seq 4, due 5

  clock.advance(25);
  const drained = loop.drainReady();
  assert.deepEqual(
    drained.map((e) => [e.userData, e.completedAtMs, e.submitSeq]),
    [
      [104n, 5, 4n],
      [102n, 10, 2n],
      [103n, 10, 3n],
      [101n, 20, 1n],
    ],
  );
});

test('linked chainId ops execute strictly in order even when first op is slower', () => {
  const clock = createVirtualClock(0);
  const loop = createArenaLoop({ clock, commitMode: 'realtime-ooo' });

  // Same chainId with linkNext: op1 (40ms) MUST complete before op2 (5ms) starts.
  loop.submit({ moduleId: 3, op: 1, userData: 10n, delayMs: 40, chainId: 'fs:1', linkNext: true });
  loop.submit({ moduleId: 3, op: 2, userData: 20n, delayMs: 5, chainId: 'fs:1', linkNext: true });
  loop.submit({ moduleId: 3, op: 3, userData: 30n, delayMs: 0, chainId: 'fs:1' });

  // Unrelated chainId completes out-of-order immediately at 10ms.
  loop.submit({ moduleId: 3, op: 9, userData: 99n, delayMs: 10, chainId: 'net:1' });

  const done = loop.runUntilIdle();
  assert.deepEqual(
    done.map((e) => [e.userData, e.completedAtMs]),
    [
      [99n, 10],
      [10n, 40],
      [20n, 45],
      [30n, 45],
    ],
  );

  const stats = loop.stats();
  assert.equal(stats.submitted, 4);
  assert.equal(stats.completed, 4);
  assert.equal(stats.pending, 0);
});

test('VirtualClock timer scheduling completes deterministically with zero wall-clock sleep', () => {
  const clock = createVirtualClock(100);
  const loop = createArenaLoop({ clock, commitMode: 'deterministic-ordered' });

  loop.submitTimer(5000, 1n);
  loop.submitTimer(1000, 2n);
  loop.submitTimer(2500, 3n);

  const t0 = performance.now();
  const done = loop.runUntilIdle();
  const elapsedRealMs = performance.now() - t0;

  assert.equal(clock.nowMs(), 5100);
  assert.equal(elapsedRealMs < 50, true, `expected near-instant completion, took ${elapsedRealMs}ms`);
  assert.deepEqual(
    done.map((e) => [e.userData, e.completedAtMs]),
    [
      [2n, 1100],
      [3n, 2600],
      [1n, 5100],
    ],
  );

  clock.reset(0);
  assert.equal(clock.nowMs(), 0);
});

test('createMonotonicClock reports monotonic mode and non-decreasing time', () => {
  const mono = createMonotonicClock();
  assert.equal(mono.mode, 'monotonic');
  const a = mono.nowMs();
  const b = mono.nowMs();
  assert.equal(b >= a, true);
});
