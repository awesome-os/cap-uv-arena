import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  CapabilityDeniedError,
  createStealifyB8gBinding,
} from '../src/addon-binding.mts';
import { createVirtualClock } from '../src/clock.mts';
import { isValidWasmHeader, runWasiModule } from '../src/wasi-loader.mts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Hand-assembled minimal valid WASI Preview 1 module:
 *   - Imports `wasi_snapshot_preview1.clock_time_get(i32, i64, i32) -> i32`
 *   - Imports `wasi_snapshot_preview1.fd_write(i32, i32, i32, i32) -> i32`
 *   - Imports `wasi_snapshot_preview1.proc_exit(i32)`
 *   - Exports `memory` (1 page) with data `"hi\n"` at offset 16 and iovec {16, 3} at offset 0
 *   - Exports `_start()` calling `clock_time_get(0, 0, 64)`, `fd_write(1, 0, 1, 72)`, `proc_exit(42)`
 */
function buildValidWasiModule(): Uint8Array {
  // Helper to encode sections with exact byte lengths
  const sec = (id: number, body: number[]) => [id, body.length, ...body];
  const str = (s: string) => [s.length, ...Array.from(Buffer.from(s, 'utf8'))];

  const typeSec = sec(1, [
    0x04,
    0x60, 0x03, 0x7f, 0x7e, 0x7f, 0x01, 0x7f, // 0: clock_time_get
    0x60, 0x04, 0x7f, 0x7f, 0x7f, 0x7f, 0x01, 0x7f, // 1: fd_write
    0x60, 0x01, 0x7f, 0x00, // 2: proc_exit
    0x60, 0x00, 0x00, // 3: _start
  ]);

  const importSec = sec(2, [
    0x03,
    ...str('wasi_snapshot_preview1'), ...str('clock_time_get'), 0x00, 0x00,
    ...str('wasi_snapshot_preview1'), ...str('fd_write'), 0x00, 0x01,
    ...str('wasi_snapshot_preview1'), ...str('proc_exit'), 0x00, 0x02,
  ]);

  const funcSec = sec(3, [0x01, 0x03]); // 1 func (_start) of type 3
  const memSec = sec(5, [0x01, 0x00, 0x01]); // 1 memory, min 1 page
  const exportSec = sec(7, [
    0x02,
    ...str('memory'), 0x02, 0x00,
    ...str('_start'), 0x00, 0x03,
  ]);

  // _start body:
  //   clock_time_get(0, 0n, 64); drop
  //   fd_write(1, 0, 1, 72); drop
  //   proc_exit(42)
  const body = [
    0x00, // 0 locals
    0x41, 0x00, 0x42, 0x00, 0x41, 0xc0, 0x00, 0x10, 0x00, 0x1a,
    0x41, 0x01, 0x41, 0x00, 0x41, 0x01, 0x41, 0xc8, 0x00, 0x10, 0x01, 0x1a,
    0x41, 0x2a, 0x10, 0x02,
    0x0b,
  ];
  const codeSec = sec(10, [0x01, body.length, ...body]);

  // Data section: iovec { ptr=16, len=3 } at offset 0, and "hi\n" at offset 16
  const dataSec = sec(11, [
    0x02,
    0x00, 0x41, 0x00, 0x0b, 0x08, 0x10, 0x00, 0x00, 0x00, 0x03, 0x00, 0x00, 0x00,
    0x00, 0x41, 0x10, 0x0b, 0x03, 0x68, 0x69, 0x0a,
  ]);

  return new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...typeSec,
    ...importSec,
    ...funcSec,
    ...memSec,
    ...exportSec,
    ...codeSec,
    ...dataSec,
  ]);
}

test('isValidWasmHeader validates \\0asm v1 header', () => {
  const valid = buildValidWasiModule();
  assert.equal(isValidWasmHeader(valid), true);
  assert.equal(isValidWasmHeader(new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0, 0, 0, 0])), false);
});

test('runWasiModule executes WASI binary through StealifyB8gBinding & VirtualClock', async () => {
  const clock = createVirtualClock(123);
  const binding = createStealifyB8gBinding({
    allowedCapabilities: ['clock', 'fs', 'arena', 'timers'],
    clock,
  });

  const result = await runWasiModule(buildValidWasiModule(), binding, {
    args: ['demo.wasm'],
    env: { MODE: 'kiosk' },
  });

  assert.equal(result.exitCode, 42);
  assert.equal(result.stdout, 'hi\n');
  assert.equal(result.stderr, '');
  assert.equal(result.backendKind, 'sab-ring');
});

test('runWasiModule rejects ungranted clock capability with CapabilityDeniedError', async () => {
  const binding = createStealifyB8gBinding({
    allowedCapabilities: ['fs'],
  });

  await assert.rejects(
    () => runWasiModule(buildValidWasiModule(), binding),
    (err: unknown) => err instanceof CapabilityDeniedError && err.capability === 'clock',
  );
});

test('standalone native stealify-b8g-loader.exe runs without Node.js', () => {
  const exe = join(root, 'dist', 'stealify-b8g-loader.exe');
  if (!existsSync(exe)) return;

  const out = execFileSync(exe, ['--selftest'], { encoding: 'utf8' });
  const parsed = JSON.parse(out.trim()) as {
    ok: boolean;
    mode: string;
    abiMagic: string;
    ringHeaderBytes: number;
    sqEntryBytes: number;
    cqEntryBytes: number;
  };
  assert.equal(parsed.ok, true);
  assert.equal(parsed.mode, 'standalone-native');
  assert.equal(parsed.abiMagic, '0x31473842');
  assert.equal(parsed.ringHeaderBytes, 64);
  assert.equal(parsed.sqEntryBytes, 64);
  assert.equal(parsed.cqEntryBytes, 32);

  const dir = mkdtempSync(join(tmpdir(), 'stealify-wasi-'));
  try {
    const wasmPath = join(dir, 'test.wasm');
    writeFileSync(wasmPath, buildValidWasiModule());
    const insp = JSON.parse(execFileSync(exe, ['--inspect', wasmPath], { encoding: 'utf8' }).trim()) as {
      ok: boolean;
      wasmVersion: number;
    };
    assert.equal(insp.ok, true);
    assert.equal(insp.wasmVersion, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
