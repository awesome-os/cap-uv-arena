import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const buildScript = join(root, 'scripts', 'build-native.mts');
const exe = join(
  root,
  'dist',
  process.platform === 'win32'
    ? 'stealify-b8g-loader.exe'
    : 'stealify-b8g-loader',
);

test('build-native.mts compiles standalone native ring binary cleanly', () => {
  const buildOut = execFileSync(process.execPath, [buildScript], {
    cwd: root,
    encoding: 'utf8',
  });
  const lines = buildOut.trim().split(/\r?\n/);
  const summary = JSON.parse(lines[lines.length - 1]!) as {
    ok: boolean;
    compiler: string;
    output: string;
    bytes: number;
  };
  assert.equal(summary.ok, true);
  assert.ok(existsSync(exe), 'compiled binary should exist');
  assert.ok(statSync(exe).size > 0, 'compiled binary should be non-empty');
  assert.equal(summary.bytes, statSync(exe).size);
});

test('standalone native binary passes --selftest ring submit/drain without Node.js', () => {
  assert.ok(existsSync(exe), 'run build-native.mts before selftest');

  const out = execFileSync(exe, ['--selftest'], { encoding: 'utf8' });
  const parsed = JSON.parse(out.trim()) as {
    ok: boolean;
    mode: string;
    abiMagic: string;
    ringHeaderBytes: number;
    sqEntryBytes: number;
    cqEntryBytes: number;
    ringSelftest: boolean;
    submitted: number;
    drained: number;
    backend: string;
    nativeKernelQueue: boolean;
  };

  assert.equal(parsed.ok, true);
  assert.equal(parsed.mode, 'standalone-native');
  assert.equal(parsed.abiMagic, '0x31473842');
  assert.equal(parsed.ringHeaderBytes, 64);
  assert.equal(parsed.sqEntryBytes, 64);
  assert.equal(parsed.cqEntryBytes, 32);
  assert.equal(parsed.ringSelftest, true);
  assert.equal(parsed.submitted, 4);
  assert.equal(parsed.drained, 4);
  if (process.platform === 'win32') {
    assert.equal(parsed.backend, 'win32-iocp');
    assert.equal(parsed.nativeKernelQueue, true);
  } else if (process.platform === 'linux') {
    assert.ok(
      parsed.backend === 'linux-io_uring' || parsed.backend === 'linux-io_uring-stub',
      `unexpected linux backend: ${parsed.backend}`,
    );
    assert.equal(parsed.nativeKernelQueue, parsed.backend === 'linux-io_uring');
  } else if (process.platform === 'darwin') {
    assert.ok(
      parsed.backend === 'macos-kqueue' || parsed.backend === 'macos-kqueue-stub',
      `unexpected darwin backend: ${parsed.backend}`,
    );
    assert.equal(parsed.nativeKernelQueue, parsed.backend === 'macos-kqueue');
  } else {
    assert.ok(parsed.backend.endsWith('-stub'));
    assert.equal(parsed.nativeKernelQueue, false);
  }
});
