/**
 * @file scripts/build-native.mts
 * @brief Zero-dependency C11 build script for `dist/stealify-b8g-loader.exe`
 *        and optional real N-API addon `dist/stealify-b8g.node`.
 *
 * Uses pure Clang (`E:\awesome-os\bin\clang.cmd` on Windows, falling back to
 * `clang` or `cc` on PATH) to compile `stealify_b8g_ring.c` +
 * `stealify_b8g_loader.c` into `dist/stealify-b8g-loader.exe` (or POSIX binary).
 *
 * When `--napi` is passed (or `NAPI_HEADERS_DIR` / `dist/.napi-headers` is
 * present), also compiles a real, loadable `dist/stealify-b8g.node` using the
 * official Node.js N-API v8 headers and, on Windows, an import library
 * generated directly from `process.execPath`'s PE export table via `zig dlltool`.
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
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
const nodeAddonOut = join(distDir, 'stealify-b8g.node');
const cachedHeadersDir = join(distDir, '.napi-headers');

const sources = [
  join(root, 'src', 'native', 'stealify_b8g_ring.c'),
  join(root, 'src', 'native', 'stealify_b8g_loader.c'),
];
const addonSources = [
  join(root, 'src', 'native', 'stealify_b8g_ring.c'),
  join(root, 'src', 'native', 'stealify_b8g_node.c'),
];

const NAPI_HEADER_FILES = [
  'node_api.h',
  'node_api_types.h',
  'js_native_api.h',
  'js_native_api_types.h',
] as const;

const NAPI_HEADERS_BASE_URL =
  'https://raw.githubusercontent.com/nodejs/node/v22.14.0/src';

const wantNapi = process.argv.includes('--napi');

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

function resolveZig(): string | null {
  if (process.platform === 'win32') {
    const awesomeZig = 'E:\\awesome-os\\.b8g-cas\\toolchains\\zig\\zig.exe';
    if (existsSync(awesomeZig)) {
      return awesomeZig;
    }
  }
  const probe = spawnSync('zig', ['version'], {
    stdio: 'ignore',
    shell: process.platform === 'win32',
  });
  return probe.status === 0 ? 'zig' : null;
}

function hasAllNapiHeaders(dir: string): boolean {
  return NAPI_HEADER_FILES.every((file) => existsSync(join(dir, file)));
}

async function ensureNapiHeaders(allowDownload: boolean): Promise<string | null> {
  const envDir = process.env['NAPI_HEADERS_DIR'];
  if (envDir && hasAllNapiHeaders(envDir)) {
    return envDir;
  }
  if (hasAllNapiHeaders(cachedHeadersDir)) {
    return cachedHeadersDir;
  }
  if (!allowDownload) {
    return null;
  }
  mkdirSync(cachedHeadersDir, { recursive: true });
  for (const file of NAPI_HEADER_FILES) {
    const res = await fetch(`${NAPI_HEADERS_BASE_URL}/${file}`);
    if (!res.ok) {
      throw new Error(`Failed to fetch ${file}: HTTP ${res.status}`);
    }
    const text = await res.text();
    writeFileSync(join(cachedHeadersDir, file), text, 'utf8');
  }
  return cachedHeadersDir;
}

function writeNodeNapiDef(defPath: string): number {
  const buf = readFileSync(process.execPath);
  const peOff = buf.readUInt32LE(0x3c);
  const numSections = buf.readUInt16LE(peOff + 6);
  const optSize = buf.readUInt16LE(peOff + 20);
  const optOff = peOff + 24;
  const magic = buf.readUInt16LE(optOff);
  const expDirOff = optOff + (magic === 0x20b ? 112 : 96);
  const expRva = buf.readUInt32LE(expDirOff);
  if (expRva === 0) {
    throw new Error('node.exe PE export directory not found');
  }
  const secOff = optOff + optSize;
  const sections: Array<{ vsize: number; va: number; rsize: number; raw: number }> = [];
  for (let i = 0; i < numSections; i++) {
    const s = secOff + i * 40;
    sections.push({
      vsize: buf.readUInt32LE(s + 8),
      va: buf.readUInt32LE(s + 12),
      rsize: buf.readUInt32LE(s + 16),
      raw: buf.readUInt32LE(s + 20),
    });
  }
  const rvaToOff = (rva: number): number => {
    for (const s of sections) {
      if (rva >= s.va && rva < s.va + Math.max(s.vsize, s.rsize)) {
        return s.raw + (rva - s.va);
      }
    }
    return -1;
  };
  const readCstr = (off: number): string => {
    let end = off;
    while (buf[end] !== 0) end++;
    return buf.toString('ascii', off, end);
  };
  const expOff = rvaToOff(expRva);
  const numNames = buf.readUInt32LE(expOff + 24);
  const namesOff = rvaToOff(buf.readUInt32LE(expOff + 32));
  const exports: string[] = [];
  for (let i = 0; i < numNames; i++) {
    const name = readCstr(rvaToOff(buf.readUInt32LE(namesOff + i * 4)));
    if (name.startsWith('napi_')) {
      exports.push(name);
    }
  }
  exports.sort();
  const def = ['LIBRARY node.exe', 'EXPORTS', ...exports.map((n) => `  ${n}`)].join('\n') + '\n';
  writeFileSync(defPath, def, 'utf8');
  return exports.length;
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
let napiAddon: { output: string; bytes: number; compiler: string } | undefined;

const headersDir = await ensureNapiHeaders(wantNapi);
if (headersDir) {
  const zig = resolveZig();
  if (process.platform === 'win32') {
    if (!zig) {
      if (wantNapi) {
        throw new Error('Windows .node build requires zig (for dlltool + cc)');
      }
    } else {
      mkdirSync(cachedHeadersDir, { recursive: true });
      const defPath = join(cachedHeadersDir, 'node_napi.def');
      const libPath = join(cachedHeadersDir, 'node_napi.lib');
      writeNodeNapiDef(defPath);
      const dt = spawnSync(
        zig,
        ['dlltool', '-m', 'i386:x86-64', '-d', defPath, '-l', libPath],
        { cwd: root, stdio: 'inherit' },
      );
      if (dt.status !== 0) {
        process.exit(dt.status ?? 1);
      }
      const cc = spawnSync(
        zig,
        [
          'cc',
          '-target',
          'x86_64-windows-gnu',
          '-std=c11',
          '-O2',
          '-Wall',
          '-Wextra',
          '-shared',
          '-DSTEALIFY_BUILD_NAPI',
          '-DNAPI_VERSION=8',
          '-DNODE_GYP_MODULE_NAME=stealify_b8g',
          `-I${headersDir}`,
          ...addonSources,
          libPath,
          '-o',
          nodeAddonOut,
        ],
        { cwd: root, stdio: 'inherit' },
      );
      if (cc.status !== 0) {
        process.exit(cc.status ?? 1);
      }
      napiAddon = {
        output: nodeAddonOut,
        bytes: statSync(nodeAddonOut).size,
        compiler: zig,
      };
    }
  } else {
    const posixArgs = [
      '-std=c11',
      '-O2',
      '-Wall',
      '-Wextra',
      '-fPIC',
      '-shared',
      ...(process.platform === 'darwin'
        ? ['-undefined', 'dynamic_lookup']
        : []),
      '-DSTEALIFY_BUILD_NAPI',
      '-DNAPI_VERSION=8',
      '-DNODE_GYP_MODULE_NAME=stealify_b8g',
      `-I${headersDir}`,
      ...addonSources,
      '-o',
      nodeAddonOut,
    ];
    const cc = spawnSync(compiler, posixArgs, { cwd: root, stdio: 'inherit' });
    if (cc.status !== 0) {
      process.exit(cc.status ?? 1);
    }
    napiAddon = {
      output: nodeAddonOut,
      bytes: statSync(nodeAddonOut).size,
      compiler,
    };
  }
}

console.log(
  JSON.stringify({
    ok: true,
    compiler,
    output: outFile,
    bytes,
    ...(napiAddon ? { napiAddon } : {}),
  }),
);
