import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  CapabilityDeniedError,
  createStealifyB8gBinding,
} from '../src/addon-binding.mts';
import { createVirtualClock } from '../src/clock.mts';
import {
  createUnifiedWasiEntrypoint,
  formatTargetTuple,
  parseSemVerTriplet,
  parseTargetTuple,
} from '../src/unified-entry.mts';
import {
  WASI_CLOCK,
  WASI_ERRNO,
  WASI_EVENTTYPE,
  WASI_OFLAGS,
  WASI_WHENCE,
  createWasiPreview1Instance,
} from '../src/wasi-preview1.mts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function writeStr(mem: WebAssembly.Memory, ptr: number, s: string): number {
  const bytes = new TextEncoder().encode(s);
  new Uint8Array(mem.buffer).set(bytes, ptr);
  return bytes.byteLength;
}

function readStr(mem: WebAssembly.Memory, ptr: number, len: number): string {
  return new TextDecoder().decode(new Uint8Array(mem.buffer).subarray(ptr, ptr + len));
}

test('web-portable WASI modules have zero node:* imports (b8g-wasi-web ready)', () => {
  for (const rel of ['src/wasi-preview1.mts', 'src/wasi-loader.mts', 'src/unified-entry.mts']) {
    const src = readFileSync(join(root, rel), 'utf8');
    assert.equal(/from\s+['"]node:/.test(src), false, `${rel} must not import node:* modules`);
  }
});

test('target tuple and SemVer-Triplet parsing round-trip cleanly', () => {
  const raw = 'linux(znver4-lto)-linux-x86_64';
  const parsed = parseTargetTuple(raw);
  assert.deepEqual(parsed, {
    platform: 'linux',
    compilerOptimizerTarget: 'znver4-lto',
    os: 'linux',
    arch: 'x86_64',
  });
  assert.equal(formatTargetTuple(parsed), raw);

  const web = parseTargetTuple('web(wasm32-simd)-wasi-wasm32');
  assert.equal(web.platform, 'web');
  assert.equal(web.arch, 'wasm32');

  const triplet = parseSemVerTriplet('0.0.0-t83251743.3d690ff6.517cde99.0');
  assert.deepEqual(triplet, {
    base: '0.0.0',
    abi: '83251743',
    signature: '3d690ff6',
    impl: '517cde99',
    patch: 0,
  });

  assert.throws(() => parseTargetTuple('invalid-tuple'));
  assert.throws(() => parseSemVerTriplet('1.2.3'));
});

test('complete wasi_snapshot_preview1 VFS, clocks, random_get, poll_oneoff, and sockets', () => {
  const clock = createVirtualClock(1000);
  const binding = createStealifyB8gBinding({
    allowedCapabilities: ['clock', 'fs', 'arena', 'timers'],
    clock,
  });
  const mem = new WebAssembly.Memory({ initial: 1 });
  const wasi = createWasiPreview1Instance(binding, {
    args: ['b8g-app', '--kiosk'],
    env: { MODE: 'standalone' },
    stdin: 'hello-stdin',
    randomSeed: 0x12345678,
    preopens: [
      {
        guestPath: '/app',
        files: {
          'manifest.json': '{"name":"demo"}',
          'assets/logo.txt': 'B8G',
        },
        readOnly: false,
      },
    ],
  });
  wasi.attachMemory(mem);
  const view = new DataView(mem.buffer);
  const imp = wasi.imports as Record<string, (...args: never[]) => number>;

  // args_sizes_get + args_get
  assert.equal(imp.args_sizes_get(0, 4), WASI_ERRNO.SUCCESS);
  assert.equal(view.getUint32(0, true), 2);
  assert.equal(imp.args_get(16, 32), WASI_ERRNO.SUCCESS);

  // environ_sizes_get + environ_get
  assert.equal(imp.environ_sizes_get(0, 4), WASI_ERRNO.SUCCESS);
  assert.equal(view.getUint32(0, true), 1);
  assert.equal(imp.environ_get(64, 80), WASI_ERRNO.SUCCESS);

  // clock_res_get + clock_time_get
  assert.equal(imp.clock_res_get(WASI_CLOCK.MONOTONIC, 128), WASI_ERRNO.SUCCESS);
  assert.equal(view.getBigUint64(128, true), 1_000_000n);
  assert.equal(imp.clock_time_get(WASI_CLOCK.REALTIME, 0n, 136), WASI_ERRNO.SUCCESS);
  assert.equal(view.getBigUint64(136, true), 1_000_000_000n);

  // random_get is deterministic when randomSeed is set
  assert.equal(imp.random_get(200, 8), WASI_ERRNO.SUCCESS);
  const r1 = Array.from(new Uint8Array(mem.buffer.slice(200, 208)));
  const wasi2 = createWasiPreview1Instance(binding, { randomSeed: 0x12345678 });
  const mem2 = new WebAssembly.Memory({ initial: 1 });
  wasi2.attachMemory(mem2);
  assert.equal((wasi2.imports.random_get as (p: number, l: number) => number)(200, 8), 0);
  assert.deepEqual(Array.from(new Uint8Array(mem2.buffer.slice(200, 208))), r1);

  // fd_prestat_get + fd_prestat_dir_name for preopen fd=3 ("/app")
  assert.equal(imp.fd_prestat_get(3, 256), WASI_ERRNO.SUCCESS);
  const preLen = view.getUint32(260, true);
  assert.equal(imp.fd_prestat_dir_name(3, 272, preLen), WASI_ERRNO.SUCCESS);
  assert.equal(readStr(mem, 272, preLen), '/app');

  // path_open existing file + fd_read + fd_seek + fd_tell + fd_close
  const nameLen = writeStr(mem, 300, 'manifest.json');
  assert.equal(imp.path_open(3, 0, 300, nameLen, 0, 0n, 0n, 0, 340), WASI_ERRNO.SUCCESS);
  const fileFd = view.getUint32(340, true);
  view.setUint32(352, 400, true); // iov.ptr
  view.setUint32(356, 64, true); // iov.len
  assert.equal(imp.fd_read(fileFd, 352, 1, 360), WASI_ERRNO.SUCCESS);
  const nread = view.getUint32(360, true);
  assert.equal(readStr(mem, 400, nread), '{"name":"demo"}');
  assert.equal(imp.fd_seek(fileFd, 0n, WASI_WHENCE.SET, 368), WASI_ERRNO.SUCCESS);
  assert.equal(imp.fd_tell(fileFd, 376), WASI_ERRNO.SUCCESS);
  assert.equal(view.getBigUint64(376, true), 0n);
  assert.equal(imp.fd_close(fileFd), WASI_ERRNO.SUCCESS);

  // path_open with CREAT + fd_write + path_rename + path_unlink_file
  const outLen = writeStr(mem, 500, 'note.txt');
  assert.equal(
    imp.path_open(3, 0, 500, outLen, WASI_OFLAGS.CREAT | WASI_OFLAGS.TRUNC, 0n, 0n, 0, 520),
    WASI_ERRNO.SUCCESS,
  );
  const outFd = view.getUint32(520, true);
  const payloadLen = writeStr(mem, 600, 'hello-vfs');
  view.setUint32(540, 600, true);
  view.setUint32(544, payloadLen, true);
  assert.equal(imp.fd_write(outFd, 540, 1, 550), WASI_ERRNO.SUCCESS);
  assert.equal(imp.fd_close(outFd), WASI_ERRNO.SUCCESS);
  assert.equal(new TextDecoder().decode(wasi.readVfsFile('/app/note.txt')), 'hello-vfs');

  const renLen = writeStr(mem, 560, 'note2.txt');
  assert.equal(imp.path_rename(3, 500, outLen, 3, 560, renLen), WASI_ERRNO.SUCCESS);
  assert.equal(wasi.readVfsFile('/app/note.txt'), undefined);
  assert.equal(new TextDecoder().decode(wasi.readVfsFile('/app/note2.txt')), 'hello-vfs');

  // path_create_directory + fd_readdir
  const dirLen = writeStr(mem, 700, 'sub');
  assert.equal(imp.path_create_directory(3, 700, dirLen), WASI_ERRNO.SUCCESS);
  assert.equal(imp.fd_readdir(3, 800, 512, 0n, 790), WASI_ERRNO.SUCCESS);
  assert.ok(view.getUint32(790, true) > 0);

  // path_unlink_file
  assert.equal(imp.path_unlink_file(3, 560, renLen), WASI_ERRNO.SUCCESS);
  assert.equal(wasi.readVfsFile('/app/note2.txt'), undefined);

  // poll_oneoff clock event
  view.setBigUint64(900, 99n, true);
  view.setUint8(908, WASI_EVENTTYPE.CLOCK);
  assert.equal(imp.poll_oneoff(900, 960, 1, 1000), WASI_ERRNO.SUCCESS);
  assert.equal(view.getUint32(1000, true), 1);
  assert.equal(view.getBigUint64(960, true), 99n);

  // sock_* denied when 'net' capability is absent
  assert.equal(imp.sock_send(), WASI_ERRNO.NOTCAPABLE);
  const netBinding = createStealifyB8gBinding({ allowedCapabilities: ['net'] });
  const netWasi = createWasiPreview1Instance(netBinding);
  assert.equal((netWasi.imports.sock_send as () => number)(), WASI_ERRNO.NOSYS);

  // clock_res_get throws CapabilityDeniedError when 'clock' is absent
  assert.throws(
    () => (netWasi.imports.clock_res_get as (id: number, p: number) => number)(0, 0),
    (err: unknown) => err instanceof CapabilityDeniedError && err.capability === 'clock',
  );
});

test('createUnifiedWasiEntrypoint mounts declarations, code, assets, and references under /b8g', () => {
  const binding = createStealifyB8gBinding({
    allowedCapabilities: ['clock', 'fs', 'arena', 'timers'],
    clock: createVirtualClock(0),
  });
  const entry = createUnifiedWasiEntrypoint(binding, {
    targetTuple: 'web(wasm32-simd)-wasi-wasm32',
    moduleTriplet: '0.0.0-t83251743.3d690ff6.517cde99.0',
    references: [
      {
        id: 'io.github.awesome-os.cap-uv-arena',
        triplet: '0.0.0-t83251743.3d690ff6.517cde99.0',
        guestPath: 'declarations/uv-arena.json',
        kind: 'declaration',
        data: '{"abi":"B8G1"}',
      },
      {
        id: 'io.github.awesome-os.sample-asset',
        triplet: '0.0.0-t00000001.00000002.00000003.0',
        guestPath: 'assets/palette.bin',
        kind: 'asset',
        data: new Uint8Array([1, 2, 3, 4]),
      },
    ],
  });

  assert.equal(formatTargetTuple(entry.targetTuple), 'web(wasm32-simd)-wasi-wasm32');
  assert.equal(entry.moduleTriplet?.abi, '83251743');
  assert.equal(entry.references.length, 2);
  assert.equal(
    new TextDecoder().decode(entry.wasi.readVfsFile('/b8g/declarations/uv-arena.json')),
    '{"abi":"B8G1"}',
  );
  assert.deepEqual(
    Array.from(entry.wasi.readVfsFile('/b8g/assets/palette.bin') ?? []),
    [1, 2, 3, 4],
  );
});
