/**
 * @file scripts/build-native.mts
 * @brief Zero-dependency C11 build script for `dist/stealify-b8g-loader.exe`.
 *
 * Uses pure Clang (`E:\awesome-os\bin\clang.cmd` on Windows, falling back to
 * `clang` or `cc` on PATH) to compile `stealify_b8g_ring.c` +
 * `stealify_b8g_loader.c` into `dist/stealify-b8g-loader.exe` (or POSIX binary).
 */

import { existsSync, mkdirSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const distDir = join(root, 'dist');
const outFile = join(
  distDir,
  process.platform === 'win32'
    ? 'stealify-b8g-loader.exe'
    : 'stealify-b8g-loader',
);

const sources = [
  join(root, 'src', 'native', 'stealify_b8g_ring.c'),
  join(root, 'src', 'native', 'stealify_b8g_loader.c'),
];

function resolveCompiler(): string {
  if (process.platform === 'win32') {
    const awesomeClang = 'E:\\awesome-os\\bin\\clang.cmd';
    if (existsSync(awesomeClang)) {
      return awesomeClang;
    }
  }
  for (const candidate of ['clang', 'cc']) {
    const probe = spawnSync(candidate, ['--version'], {
      stdio: 'ignore',
      shell: process.platform === 'win32',
    });
    if (probe.status === 0) {
      return candidate;
    }
  }
  throw new Error(
    'No C11 compiler found (checked E:\\awesome-os\\bin\\clang.cmd, clang, cc)',
  );
}

mkdirSync(distDir, { recursive: true });

const compiler = resolveCompiler();
const args = [
  '-std=c11',
  '-O2',
  '-Wall',
  '-Wextra',
  '-Wpedantic',
  ...(process.platform === 'win32' ? ['-D_CRT_SECURE_NO_WARNINGS'] : []),
  ...sources,
  '-o',
  outFile,
];

const useCmdWrapper =
  process.platform === 'win32' && compiler.toLowerCase().endsWith('.cmd');

const result = useCmdWrapper
  ? spawnSync('cmd.exe', ['/d', '/s', '/c', compiler, ...args], {
      cwd: root,
      stdio: 'inherit',
    })
  : spawnSync(compiler, args, {
      cwd: root,
      stdio: 'inherit',
    });

if (result.error) {
  throw result.error;
}
if (result.status !== 0) {
  process.exit(result.status ?? 1);
}

const bytes = statSync(outFile).size;
console.log(
  JSON.stringify({
    ok: true,
    compiler,
    output: outFile,
    bytes,
  }),
);
