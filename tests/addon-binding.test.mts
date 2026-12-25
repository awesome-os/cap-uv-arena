import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CapabilityDeniedError,
  STEALIFY_B8G_ABI_MAGIC_V1,
  UV_CAPABILITIES,
  createNodeShellShim,
  createStealifyB8gBinding,
  type StealifyNativeAddon,
} from '../src/addon-binding.mts';
import type { CqEntry, SqOp } from '../src/arena-loop.mts';
import { createVirtualClock } from '../src/clock.mts';

test('UV_CAPABILITIES lists all expected capabilities', () => {
  assert.deepEqual(UV_CAPABILITIES, [
    'timers',
    'fs',
    'net',
    'pipes',
    'process',
    'clock',
    'arena',
  ]);
});

test('capability enforcement allows granted ops and throws CapabilityDeniedError for denied ops', () => {
  const clock = createVirtualClock(100);
  const binding = createStealifyB8gBinding({
    allowedCapabilities: ['clock'],
    clock,
  });

  assert.equal(binding.hasCapability('clock'), true);
  assert.equal(binding.hasCapability('timers'), false);
  assert.equal(binding.hasCapability('arena'), false);
  assert.equal(binding.nowMs(), 100);

  assert.throws(
    () => binding.setTimer(10, 1n),
    (err: unknown) => {
      assert.ok(err instanceof CapabilityDeniedError);
      assert.equal(err.name, 'CapabilityDeniedError');
      assert.equal(err.capability, 'timers');
      assert.equal(err.operation, 'setTimer');
      return true;
    },
  );

  assert.throws(
    () =>
      binding.submit({
        moduleId: 1,
        op: 1,
        userData: 99n,
        delayMs: 5,
      }),
    (err: unknown) => {
      assert.ok(err instanceof CapabilityDeniedError);
      assert.equal(err.capability, 'arena');
      assert.equal(err.operation, 'submit');
      return true;
    },
  );

  assert.throws(
    () => binding.drainReady(),
    (err: unknown) => {
      assert.ok(err instanceof CapabilityDeniedError);
      assert.equal(err.capability, 'arena');
      assert.equal(err.operation, 'drainReady');
      return true;
    },
  );
});

test('delegates to native addon when provided (backendKind === native-addon)', () => {
  const submitted: SqOp[] = [];
  const queuedCompletions: CqEntry[] = [];
  let closed = false;

  const mockAddon: StealifyNativeAddon = {
    abiMagic: STEALIFY_B8G_ABI_MAGIC_V1,
    submit(op: SqOp): bigint {
      submitted.push(op);
      const seq = BigInt(submitted.length);
      queuedCompletions.push({
        userData: op.userData,
        result: 0,
        completedAtMs: 42,
        submitSeq: seq,
        chainId: op.chainId,
      });
      return seq;
    },
    drain(): CqEntry[] {
      return queuedCompletions.splice(0, queuedCompletions.length);
    },
    close(): void {
      closed = true;
    },
  };

  const clock = createVirtualClock(0);
  const binding = createStealifyB8gBinding({
    allowedCapabilities: ['arena', 'timers', 'clock'],
    addon: mockAddon,
    clock,
  });

  assert.equal(binding.backendKind, 'native-addon');

  const seq1 = binding.submit({
    moduleId: 2,
    op: 3,
    userData: 101n,
  });
  const seq2 = binding.setTimer(25, 202n, 'chain-a');

  assert.equal(seq1, 1n);
  assert.equal(seq2, 2n);
  assert.equal(submitted.length, 2);
  assert.equal(submitted[1].chainId, 'chain-a');

  const drained = binding.drainReady();
  assert.equal(drained.length, 2);
  assert.equal(drained[0].userData, 101n);
  assert.equal(drained[1].userData, 202n);

  const stats = binding.stats();
  assert.equal(stats.backendKind, 'native-addon');
  assert.equal(stats.submitted, 2);
  assert.equal(stats.completed, 2);
  assert.equal(stats.pending, 0);

  binding.close();
  assert.equal(closed, true);
});

test('rejects native addon with wrong ABI magic', () => {
  const badAddon: StealifyNativeAddon = {
    abiMagic: 0xdeadbeef,
    submit: () => 0n,
    drain: () => [],
    close: () => {},
  };

  assert.throws(
    () =>
      createStealifyB8gBinding({
        allowedCapabilities: ['arena'],
        addon: badAddon,
      }),
    /ABI magic/,
  );
});

test('falls back to SharedArrayBuffer ring when no addon is provided (backendKind === sab-ring)', () => {
  const clock = createVirtualClock(0);
  const binding = createStealifyB8gBinding({
    allowedCapabilities: ['arena', 'timers', 'clock'],
    clock,
    commitMode: 'deterministic-ordered',
  });

  assert.equal(binding.backendKind, 'sab-ring');

  binding.setTimer(50, 1n);
  binding.setTimer(10, 2n);

  assert.equal(binding.drainReady().length, 0);

  clock.advance(15);
  const first = binding.drainReady();
  assert.equal(first.length, 1);
  assert.equal(first[0].userData, 2n);

  clock.advance(40);
  const second = binding.drainReady();
  assert.equal(second.length, 1);
  assert.equal(second[0].userData, 1n);

  const stats = binding.stats();
  assert.equal(stats.backendKind, 'sab-ring');
  assert.equal(stats.submitted, 2);
  assert.equal(stats.completed, 2);
  assert.equal(stats.pending, 0);
  assert.equal(stats.commitMode, 'deterministic-ordered');
  assert.equal(stats.clockMode, 'virtual');
  assert.ok(stats.ringBytes > 0);
});

test('createNodeShellShim fires timers via VirtualClock and respects clearTimeout', () => {
  const clock = createVirtualClock(0);
  const binding = createStealifyB8gBinding({
    allowedCapabilities: ['timers', 'clock'],
    clock,
  });
  const shim = createNodeShellShim(binding);

  const fired: string[] = [];
  shim.setTimeout(() => fired.push('late'), 50);
  const cancelledId = shim.setTimeout(() => fired.push('cancelled'), 20);
  shim.setTimeout(() => fired.push('early'), 10);
  shim.clearTimeout(cancelledId);

  assert.equal(shim.now(), 0);
  assert.equal(shim.flush(), 0);
  assert.deepEqual(fired, []);

  clock.advance(25);
  assert.equal(shim.flush(), 1);
  assert.deepEqual(fired, ['early']);

  clock.advance(25);
  assert.equal(shim.now(), 50);
  assert.equal(shim.flush(), 1);
  assert.deepEqual(fired, ['early', 'late']);
});

test('createNodeShellShim blocks timers and clock when capabilities are revoked', () => {
  const clock = createVirtualClock(0);
  const binding = createStealifyB8gBinding({
    allowedCapabilities: [],
    clock,
  });
  const shim = createNodeShellShim(binding);

  assert.throws(
    () => shim.setTimeout(() => {}, 10),
    (err: unknown) => {
      assert.ok(err instanceof CapabilityDeniedError);
      assert.equal(err.capability, 'timers');
      assert.equal(err.operation, 'setTimeout');
      return true;
    },
  );

  assert.throws(
    () => shim.clearTimeout(1),
    (err: unknown) => {
      assert.ok(err instanceof CapabilityDeniedError);
      assert.equal(err.capability, 'timers');
      assert.equal(err.operation, 'clearTimeout');
      return true;
    },
  );

  assert.throws(
    () => shim.now(),
    (err: unknown) => {
      assert.ok(err instanceof CapabilityDeniedError);
      assert.equal(err.capability, 'clock');
      assert.equal(err.operation, 'nowMs');
      return true;
    },
  );
});
