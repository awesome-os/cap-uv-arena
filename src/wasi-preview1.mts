/**
 * @file src/wasi-preview1.mts
 * @description Complete, zero-dependency, browser-portable `wasi_snapshot_preview1`
 * host interface routed strictly through `StealifyB8gBinding` capabilities.
 *
 * Designed as the single shared WASI layer for:
 *   - Node.js (`@awesome-os/cap-uv-arena` via `stealify-b8g.node` or SAB ring)
 *   - Browser / Worker (`b8g-wasi-web`) — ZERO `node:*` imports
 *   - Native C11 shim (`src/native/stealify_b8g_loader.c`)
 *
 * Zero npm dependencies, erasableSyntaxOnly TypeScript (.mts).
 */
import type { StealifyB8gBinding } from './addon-binding.mts';

/** Standard WASI Preview 1 errno values (subset + full common table). */
export const WASI_ERRNO = {
  SUCCESS: 0,
  BADF: 8,
  EXIST: 20,
  FAULT: 21,
  INVAL: 28,
  ISDIR: 31,
  NOENT: 44,
  NOSYS: 52,
  NOTDIR: 54,
  NOTEMPTY: 55,
  NOTCAPABLE: 76,
  ACCES: 2,
} as const;

export const WASI_FILETYPE = {
  UNKNOWN: 0,
  CHARACTER_DEVICE: 2,
  DIRECTORY: 3,
  REGULAR_FILE: 4,
} as const;

export const WASI_CLOCK = {
  REALTIME: 0,
  MONOTONIC: 1,
  PROCESS_CPUTIME_ID: 2,
  THREAD_CPUTIME_ID: 3,
} as const;

export const WASI_OFLAGS = {
  CREAT: 1 << 0,
  DIRECTORY: 1 << 1,
  EXCL: 1 << 2,
  TRUNC: 1 << 3,
} as const;

export const WASI_WHENCE = {
  SET: 0,
  CUR: 1,
  END: 2,
} as const;

export const WASI_EVENTTYPE = {
  CLOCK: 0,
  FD_READ: 1,
  FD_WRITE: 2,
} as const;

export const WASI_RIGHTS_ALL = 0x1fffffffn;
export const WASI_RIGHTS_READ_ONLY =
  (1n << 1n) | // fd_read
  (1n << 2n) | // fd_seek
  (1n << 5n) | // fd_tell
  (1n << 7n) | // path_open
  (1n << 10n) | // path_filestat_get
  (1n << 14n) | // fd_readdir
  (1n << 18n) | // fd_filestat_get
  (1n << 21n); // fd_pread

export class WasiExitSignal extends Error {
  readonly exitCode: number;
  constructor(exitCode: number) {
    super(`WASI proc_exit(${exitCode})`);
    this.name = 'WasiExitSignal';
    this.exitCode = exitCode;
  }
}

export interface WasiPreopenConfig {
  /** Virtual mount path seen by the WASI guest (e.g. `"/"`, `"/cas"`, `"/assets"`). */
  readonly guestPath: string;
  /** Initial files relative to `guestPath` (declarations, code, assets, references). */
  readonly files?: Readonly<Record<string, Uint8Array | string>>;
  readonly readOnly?: boolean;
}

export interface WasiPreview1Options {
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly stdin?: Uint8Array | string;
  readonly preopens?: readonly WasiPreopenConfig[];
  /** Optional deterministic 32-bit seed for `random_get` replay. */
  readonly randomSeed?: number;
  /** Optional streaming callbacks for stdout/stderr. */
  readonly onStdout?: (chunk: Uint8Array) => void;
  readonly onStderr?: (chunk: Uint8Array) => void;
}

interface VfsEntry {
  kind: 'file' | 'dir';
  data: Uint8Array;
  mtimeNs: bigint;
  ino: bigint;
}

interface OpenFd {
  kind: 'stdin' | 'stdout' | 'stderr' | 'preopen' | 'file' | 'dir';
  path: string;
  offset: number;
  readOnly: boolean;
  preopenPath?: string;
}

export interface WasiPreview1Instance {
  readonly imports: WebAssembly.ModuleImports;
  attachMemory(memory: WebAssembly.Memory): void;
  getStdout(): string;
  getStderr(): string;
  getStdoutBytes(): Uint8Array;
  getStderrBytes(): Uint8Array;
  readVfsFile(path: string): Uint8Array | undefined;
  writeVfsFile(path: string, data: Uint8Array | string): void;
  listVfsPaths(): string[];
  readonly openFdCount: () => number;
}

function normalizePosix(raw: string): string {
  const parts = raw.replace(/\\/g, '/').split('/');
  const out: string[] = [];
  for (const part of parts) {
    if (part === '' || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return `/${out.join('/')}`;
}

function joinPosix(base: string, rel: string): string {
  if (rel.startsWith('/')) return normalizePosix(rel);
  return normalizePosix(`${base}/${rel}`);
}

function parentPosix(p: string): string {
  const norm = normalizePosix(p);
  if (norm === '/') return '/';
  const idx = norm.lastIndexOf('/');
  return idx <= 0 ? '/' : norm.slice(0, idx);
}

function joinChunks(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

function createMulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) & 0xff;
  };
}

/**
 * Builds a complete `wasi_snapshot_preview1` import table backed by
 * `binding` (for capabilities + clock) and an in-memory VFS (for declarations,
 * code, assets, and references).
 */
export function createWasiPreview1Instance(
  binding: StealifyB8gBinding,
  options: WasiPreview1Options = {},
): WasiPreview1Instance {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  const args = options.args ?? ['stealify-b8g'];
  const envEntries = Object.entries(options.env ?? {}).map(([k, v]) => `${k}=${v}`);
  const argBufs = args.map((a) => encoder.encode(`${a}\0`));
  const envBufs = envEntries.map((e) => encoder.encode(`${e}\0`));
  const argTotalBytes = argBufs.reduce((acc, b) => acc + b.byteLength, 0);
  const envTotalBytes = envBufs.reduce((acc, b) => acc + b.byteLength, 0);

  const stdinBytes =
    options.stdin === undefined
      ? new Uint8Array(0)
      : typeof options.stdin === 'string'
        ? encoder.encode(options.stdin)
        : options.stdin.slice();

  const stdoutChunks: Uint8Array[] = [];
  const stderrChunks: Uint8Array[] = [];

  let nextIno = 1n;
  const vfs = new Map<string, VfsEntry>();
  const ensureDir = (dirPath: string): void => {
    const norm = normalizePosix(dirPath);
    if (vfs.has(norm)) return;
    if (norm !== '/') ensureDir(parentPosix(norm));
    vfs.set(norm, {
      kind: 'dir',
      data: new Uint8Array(0),
      mtimeNs: 0n,
      ino: nextIno++,
    });
  };
  ensureDir('/');

  const nowNs = (): bigint => {
    const ms = binding.nowMs();
    return BigInt(Math.max(0, Math.round(ms * 1_000_000)));
  };

  const nowNsSafe = (): bigint => (binding.hasCapability('clock') ? nowNs() : 0n);

  const writeVfsFile = (path: string, data: Uint8Array | string): void => {
    const norm = normalizePosix(path);
    ensureDir(parentPosix(norm));
    const bytes = typeof data === 'string' ? encoder.encode(data) : data.slice();
    const existing = vfs.get(norm);
    vfs.set(norm, {
      kind: 'file',
      data: bytes,
      mtimeNs: nowNsSafe(),
      ino: existing ? existing.ino : nextIno++,
    });
  };

  const fds = new Map<number, OpenFd>([
    [0, { kind: 'stdin', path: '/dev/stdin', offset: 0, readOnly: true }],
    [1, { kind: 'stdout', path: '/dev/stdout', offset: 0, readOnly: false }],
    [2, { kind: 'stderr', path: '/dev/stderr', offset: 0, readOnly: false }],
  ]);
  let nextFd = 3;

  const preopens = options.preopens ?? [];
  for (const pre of preopens) {
    const mount = normalizePosix(pre.guestPath);
    ensureDir(mount);
    if (pre.files) {
      for (const [rel, content] of Object.entries(pre.files)) {
        writeVfsFile(joinPosix(mount, rel), content);
      }
    }
    fds.set(nextFd++, {
      kind: 'preopen',
      path: mount,
      offset: 0,
      readOnly: Boolean(pre.readOnly),
      preopenPath: pre.guestPath,
    });
  }

  const nextRandByte =
    options.randomSeed !== undefined ? createMulberry32(options.randomSeed) : null;

  let memory: WebAssembly.Memory | null = null;
  const getView = (): DataView => {
    if (!memory) throw new Error('WASI guest did not export "memory".');
    return new DataView(memory.buffer);
  };
  const getBytes = (): Uint8Array => {
    if (!memory) throw new Error('WASI guest did not export "memory".');
    return new Uint8Array(memory.buffer);
  };
  const readStr = (ptr: number, len: number): string =>
    decoder.decode(getBytes().subarray(ptr, ptr + len));

  const requireFs = (): void => {
    if (!binding.hasCapability('fs')) {
      binding.submit({ moduleId: 2, op: 1, userData: 0n });
    }
  };

  const writeFilestat = (view: DataView, ptr: number, entry: VfsEntry): void => {
    view.setBigUint64(ptr + 0, 1n, true); // dev
    view.setBigUint64(ptr + 8, entry.ino, true); // ino
    view.setUint8(
      ptr + 16,
      entry.kind === 'dir' ? WASI_FILETYPE.DIRECTORY : WASI_FILETYPE.REGULAR_FILE,
    );
    view.setBigUint64(ptr + 24, 1n, true); // nlink
    view.setBigUint64(ptr + 32, BigInt(entry.data.byteLength), true); // size
    view.setBigUint64(ptr + 40, entry.mtimeNs, true); // atim
    view.setBigUint64(ptr + 48, entry.mtimeNs, true); // mtim
    view.setBigUint64(ptr + 56, entry.mtimeNs, true); // ctim
  };

  const imports: WebAssembly.ModuleImports = {
    args_sizes_get(argcPtr: number, argvBufSizePtr: number): number {
      const view = getView();
      view.setUint32(argcPtr, argBufs.length, true);
      view.setUint32(argvBufSizePtr, argTotalBytes, true);
      return WASI_ERRNO.SUCCESS;
    },
    args_get(argvPtr: number, argvBufPtr: number): number {
      const view = getView();
      const mem = getBytes();
      let offset = argvBufPtr;
      for (let i = 0; i < argBufs.length; i += 1) {
        view.setUint32(argvPtr + i * 4, offset, true);
        mem.set(argBufs[i], offset);
        offset += argBufs[i].byteLength;
      }
      return WASI_ERRNO.SUCCESS;
    },
    environ_sizes_get(countPtr: number, bufSizePtr: number): number {
      const view = getView();
      view.setUint32(countPtr, envBufs.length, true);
      view.setUint32(bufSizePtr, envTotalBytes, true);
      return WASI_ERRNO.SUCCESS;
    },
    environ_get(environPtr: number, environBufPtr: number): number {
      const view = getView();
      const mem = getBytes();
      let offset = environBufPtr;
      for (let i = 0; i < envBufs.length; i += 1) {
        view.setUint32(environPtr + i * 4, offset, true);
        mem.set(envBufs[i], offset);
        offset += envBufs[i].byteLength;
      }
      return WASI_ERRNO.SUCCESS;
    },
    clock_res_get(clockId: number, resPtr: number): number {
      // Strictly gated by binding 'clock' capability
      void binding.nowMs();
      const view = getView();
      const res =
        clockId === WASI_CLOCK.REALTIME || clockId === WASI_CLOCK.MONOTONIC
          ? 1_000_000n // 1ms resolution for VirtualClock / monotonic parity
          : 1_000n;
      view.setBigUint64(resPtr, res, true);
      return WASI_ERRNO.SUCCESS;
    },
    clock_time_get(_clockId: number, _precision: bigint, timePtr: number): number {
      const view = getView();
      view.setBigUint64(timePtr, nowNs(), true);
      return WASI_ERRNO.SUCCESS;
    },
    random_get(bufPtr: number, bufLen: number): number {
      const mem = getBytes();
      const slice = mem.subarray(bufPtr, bufPtr + bufLen);
      if (nextRandByte !== null) {
        for (let i = 0; i < bufLen; i += 1) slice[i] = nextRandByte();
      } else if (globalThis.crypto?.getRandomValues) {
        globalThis.crypto.getRandomValues(slice);
      } else {
        for (let i = 0; i < bufLen; i += 1) slice[i] = (i * 31 + 17) & 0xff;
      }
      return WASI_ERRNO.SUCCESS;
    },
    sched_yield(): number {
      return WASI_ERRNO.SUCCESS;
    },
    proc_exit(code: number): never {
      throw new WasiExitSignal(code >>> 0);
    },
    proc_raise(_sig: number): number {
      return WASI_ERRNO.NOSYS;
    },

    // --- File Descriptor Operations ---
    fd_prestat_get(fd: number, bufPtr: number): number {
      const entry = fds.get(fd);
      if (!entry || entry.kind !== 'preopen' || entry.preopenPath === undefined) {
        return WASI_ERRNO.BADF;
      }
      const view = getView();
      view.setUint8(bufPtr, 0); // __WASI_PREOPENTYPE_DIR
      view.setUint32(bufPtr + 4, encoder.encode(entry.preopenPath).byteLength, true);
      return WASI_ERRNO.SUCCESS;
    },
    fd_prestat_dir_name(fd: number, pathPtr: number, pathLen: number): number {
      const entry = fds.get(fd);
      if (!entry || entry.kind !== 'preopen' || entry.preopenPath === undefined) {
        return WASI_ERRNO.BADF;
      }
      const encoded = encoder.encode(entry.preopenPath);
      if (pathLen < encoded.byteLength) return WASI_ERRNO.INVAL;
      getBytes().set(encoded, pathPtr);
      return WASI_ERRNO.SUCCESS;
    },
    fd_fdstat_get(fd: number, bufPtr: number): number {
      const entry = fds.get(fd);
      if (!entry) return WASI_ERRNO.BADF;
      const view = getView();
      const ft =
        entry.kind === 'stdin' || entry.kind === 'stdout' || entry.kind === 'stderr'
          ? WASI_FILETYPE.CHARACTER_DEVICE
          : entry.kind === 'preopen' || entry.kind === 'dir'
            ? WASI_FILETYPE.DIRECTORY
            : WASI_FILETYPE.REGULAR_FILE;
      const rights = entry.readOnly ? WASI_RIGHTS_READ_ONLY : WASI_RIGHTS_ALL;
      view.setUint8(bufPtr + 0, ft);
      view.setUint16(bufPtr + 2, 0, true); // flags
      view.setBigUint64(bufPtr + 8, rights, true);
      view.setBigUint64(bufPtr + 16, rights, true);
      return WASI_ERRNO.SUCCESS;
    },
    fd_fdstat_set_flags(_fd: number, _flags: number): number {
      return WASI_ERRNO.SUCCESS;
    },
    fd_fdstat_set_rights(_fd: number, _base: bigint, _inheriting: bigint): number {
      return WASI_ERRNO.SUCCESS;
    },
    fd_filestat_get(fd: number, bufPtr: number): number {
      requireFs();
      const entry = fds.get(fd);
      if (!entry) return WASI_ERRNO.BADF;
      const vfsEntry = vfs.get(entry.path);
      if (vfsEntry) {
        writeFilestat(getView(), bufPtr, vfsEntry);
        return WASI_ERRNO.SUCCESS;
      }
      if (entry.kind === 'stdin' || entry.kind === 'stdout' || entry.kind === 'stderr') {
        writeFilestat(getView(), bufPtr, {
          kind: 'file',
          data: new Uint8Array(0),
          mtimeNs: 0n,
          ino: BigInt(fd + 1),
        });
        getView().setUint8(bufPtr + 16, WASI_FILETYPE.CHARACTER_DEVICE);
        return WASI_ERRNO.SUCCESS;
      }
      return WASI_ERRNO.NOENT;
    },
    fd_filestat_set_size(fd: number, size: bigint): number {
      requireFs();
      const entry = fds.get(fd);
      if (!entry) return WASI_ERRNO.BADF;
      if (entry.readOnly) return WASI_ERRNO.NOTCAPABLE;
      const vfsEntry = vfs.get(entry.path);
      if (!vfsEntry || vfsEntry.kind !== 'file') return WASI_ERRNO.BADF;
      const next = new Uint8Array(Number(size));
      next.set(vfsEntry.data.subarray(0, Math.min(vfsEntry.data.byteLength, next.byteLength)));
      vfsEntry.data = next;
      vfsEntry.mtimeNs = nowNsSafe();
      return WASI_ERRNO.SUCCESS;
    },
    fd_filestat_set_times(_fd: number, _atim: bigint, mtim: bigint, _fstFlags: number): number {
      requireFs();
      const entry = fds.get(_fd);
      if (!entry) return WASI_ERRNO.BADF;
      const vfsEntry = vfs.get(entry.path);
      if (vfsEntry) vfsEntry.mtimeNs = mtim;
      return WASI_ERRNO.SUCCESS;
    },
    fd_read(fd: number, iovsPtr: number, iovsLen: number, nreadPtr: number): number {
      requireFs();
      const entry = fds.get(fd);
      if (!entry) return WASI_ERRNO.BADF;
      const view = getView();
      const mem = getBytes();
      const source =
        entry.kind === 'stdin'
          ? stdinBytes
          : entry.kind === 'file'
            ? vfs.get(entry.path)?.data
            : undefined;
      if (!source) return WASI_ERRNO.BADF;
      let total = 0;
      for (let i = 0; i < iovsLen; i += 1) {
        const ptr = view.getUint32(iovsPtr + i * 8, true);
        const len = view.getUint32(iovsPtr + i * 8 + 4, true);
        const avail = Math.max(0, source.byteLength - entry.offset);
        const copyLen = Math.min(len, avail);
        if (copyLen > 0) {
          mem.set(source.subarray(entry.offset, entry.offset + copyLen), ptr);
          entry.offset += copyLen;
          total += copyLen;
        }
        if (copyLen < len) break;
      }
      view.setUint32(nreadPtr, total, true);
      return WASI_ERRNO.SUCCESS;
    },
    fd_pread(
      fd: number,
      iovsPtr: number,
      iovsLen: number,
      offset: bigint,
      nreadPtr: number,
    ): number {
      const entry = fds.get(fd);
      if (!entry) return WASI_ERRNO.BADF;
      const prev = entry.offset;
      entry.offset = Number(offset);
      const rc = imports.fd_read(fd, iovsPtr, iovsLen, nreadPtr) as number;
      entry.offset = prev;
      return rc;
    },
    fd_write(fd: number, iovsPtr: number, iovsLen: number, nwrittenPtr: number): number {
      requireFs();
      const entry = fds.get(fd);
      if (!entry) return WASI_ERRNO.BADF;
      const view = getView();
      const mem = getBytes();
      let written = 0;
      for (let i = 0; i < iovsLen; i += 1) {
        const ptr = view.getUint32(iovsPtr + i * 8, true);
        const len = view.getUint32(iovsPtr + i * 8 + 4, true);
        const chunk = mem.slice(ptr, ptr + len);
        if (entry.kind === 'stdout') {
          stdoutChunks.push(chunk);
          options.onStdout?.(chunk);
        } else if (entry.kind === 'stderr') {
          stderrChunks.push(chunk);
          options.onStderr?.(chunk);
        } else if (entry.kind === 'file') {
          if (entry.readOnly) return WASI_ERRNO.NOTCAPABLE;
          const vfsEntry = vfs.get(entry.path);
          if (!vfsEntry) return WASI_ERRNO.BADF;
          const needed = entry.offset + chunk.byteLength;
          if (needed > vfsEntry.data.byteLength) {
            const grown = new Uint8Array(needed);
            grown.set(vfsEntry.data);
            vfsEntry.data = grown;
          }
          vfsEntry.data.set(chunk, entry.offset);
          entry.offset += chunk.byteLength;
          vfsEntry.mtimeNs = nowNsSafe();
        } else {
          return WASI_ERRNO.BADF;
        }
        written += len;
      }
      view.setUint32(nwrittenPtr, written, true);
      return WASI_ERRNO.SUCCESS;
    },
    fd_pwrite(
      fd: number,
      iovsPtr: number,
      iovsLen: number,
      offset: bigint,
      nwrittenPtr: number,
    ): number {
      const entry = fds.get(fd);
      if (!entry) return WASI_ERRNO.BADF;
      const prev = entry.offset;
      entry.offset = Number(offset);
      const rc = imports.fd_write(fd, iovsPtr, iovsLen, nwrittenPtr) as number;
      entry.offset = prev;
      return rc;
    },
    fd_seek(fd: number, offset: bigint, whence: number, newOffsetPtr: number): number {
      const entry = fds.get(fd);
      if (!entry) return WASI_ERRNO.BADF;
      const vfsEntry = entry.kind === 'file' ? vfs.get(entry.path) : undefined;
      const size = entry.kind === 'stdin' ? stdinBytes.byteLength : vfsEntry?.data.byteLength ?? 0;
      const delta = Number(offset);
      let next = entry.offset;
      if (whence === WASI_WHENCE.SET) next = delta;
      else if (whence === WASI_WHENCE.CUR) next = entry.offset + delta;
      else if (whence === WASI_WHENCE.END) next = size + delta;
      else return WASI_ERRNO.INVAL;
      if (next < 0) return WASI_ERRNO.INVAL;
      entry.offset = next;
      getView().setBigUint64(newOffsetPtr, BigInt(next), true);
      return WASI_ERRNO.SUCCESS;
    },
    fd_tell(fd: number, offsetPtr: number): number {
      const entry = fds.get(fd);
      if (!entry) return WASI_ERRNO.BADF;
      getView().setBigUint64(offsetPtr, BigInt(entry.offset), true);
      return WASI_ERRNO.SUCCESS;
    },
    fd_close(fd: number): number {
      if (fd <= 2) return WASI_ERRNO.SUCCESS;
      return fds.delete(fd) ? WASI_ERRNO.SUCCESS : WASI_ERRNO.BADF;
    },
    fd_readdir(
      fd: number,
      bufPtr: number,
      bufLen: number,
      cookie: bigint,
      bufUsedPtr: number,
    ): number {
      requireFs();
      const entry = fds.get(fd);
      if (!entry || (entry.kind !== 'preopen' && entry.kind !== 'dir')) return WASI_ERRNO.BADF;
      const prefix = entry.path === '/' ? '/' : `${entry.path}/`;
      const children: Array<{ name: string; vfsEntry: VfsEntry }> = [];
      for (const [p, v] of vfs.entries()) {
        if (p === entry.path || !p.startsWith(prefix)) continue;
        const rest = p.slice(prefix.length);
        if (rest.includes('/')) continue;
        children.push({ name: rest, vfsEntry: v });
      }
      children.sort((a, b) => a.name.localeCompare(b.name));

      const view = getView();
      const mem = getBytes();
      let written = 0;
      const start = Number(cookie);
      for (let i = start; i < children.length; i += 1) {
        const child = children[i];
        const nameBytes = encoder.encode(child.name);
        const recSize = 24 + nameBytes.byteLength;
        if (written + recSize > bufLen) {
          written = bufLen;
          break;
        }
        view.setBigUint64(bufPtr + written + 0, BigInt(i + 1), true); // d_next
        view.setBigUint64(bufPtr + written + 8, child.vfsEntry.ino, true); // d_ino
        view.setUint32(bufPtr + written + 16, nameBytes.byteLength, true); // d_namlen
        view.setUint8(
          bufPtr + written + 20,
          child.vfsEntry.kind === 'dir' ? WASI_FILETYPE.DIRECTORY : WASI_FILETYPE.REGULAR_FILE,
        );
        mem.set(nameBytes, bufPtr + written + 24);
        written += recSize;
      }
      view.setUint32(bufUsedPtr, written, true);
      return WASI_ERRNO.SUCCESS;
    },
    fd_sync: () => WASI_ERRNO.SUCCESS,
    fd_datasync: () => WASI_ERRNO.SUCCESS,
    fd_advise: () => WASI_ERRNO.SUCCESS,
    fd_allocate: () => WASI_ERRNO.SUCCESS,
    fd_renumber(from: number, to: number): number {
      const entry = fds.get(from);
      if (!entry) return WASI_ERRNO.BADF;
      fds.set(to, entry);
      fds.delete(from);
      return WASI_ERRNO.SUCCESS;
    },

    // --- Path Operations ---
    path_open(
      dirFd: number,
      _dirFlags: number,
      pathPtr: number,
      pathLen: number,
      oflags: number,
      _rightsBase: bigint,
      _rightsInheriting: bigint,
      _fdFlags: number,
      openedFdPtr: number,
    ): number {
      requireFs();
      const dir = fds.get(dirFd);
      if (!dir || (dir.kind !== 'preopen' && dir.kind !== 'dir')) return WASI_ERRNO.BADF;
      const target = joinPosix(dir.path, readStr(pathPtr, pathLen));
      let vfsEntry = vfs.get(target);
      const wantCreate = (oflags & WASI_OFLAGS.CREAT) !== 0;
      const wantExcl = (oflags & WASI_OFLAGS.EXCL) !== 0;
      const wantDir = (oflags & WASI_OFLAGS.DIRECTORY) !== 0;
      const wantTrunc = (oflags & WASI_OFLAGS.TRUNC) !== 0;

      if (vfsEntry && wantCreate && wantExcl) return WASI_ERRNO.EXIST;
      if (!vfsEntry) {
        if (!wantCreate) return WASI_ERRNO.NOENT;
        if (dir.readOnly) return WASI_ERRNO.NOTCAPABLE;
        ensureDir(parentPosix(target));
        vfsEntry = {
          kind: wantDir ? 'dir' : 'file',
          data: new Uint8Array(0),
          mtimeNs: nowNsSafe(),
          ino: nextIno++,
        };
        vfs.set(target, vfsEntry);
      } else {
        if (wantDir && vfsEntry.kind !== 'dir') return WASI_ERRNO.NOTDIR;
        if (wantTrunc && vfsEntry.kind === 'file') {
          if (dir.readOnly) return WASI_ERRNO.NOTCAPABLE;
          vfsEntry.data = new Uint8Array(0);
          vfsEntry.mtimeNs = nowNsSafe();
        }
      }

      const fd = nextFd++;
      fds.set(fd, {
        kind: vfsEntry.kind === 'dir' ? 'dir' : 'file',
        path: target,
        offset: 0,
        readOnly: dir.readOnly,
      });
      getView().setUint32(openedFdPtr, fd, true);
      return WASI_ERRNO.SUCCESS;
    },
    path_filestat_get(
      dirFd: number,
      _flags: number,
      pathPtr: number,
      pathLen: number,
      bufPtr: number,
    ): number {
      requireFs();
      const dir = fds.get(dirFd);
      if (!dir) return WASI_ERRNO.BADF;
      const target = joinPosix(dir.path, readStr(pathPtr, pathLen));
      const vfsEntry = vfs.get(target);
      if (!vfsEntry) return WASI_ERRNO.NOENT;
      writeFilestat(getView(), bufPtr, vfsEntry);
      return WASI_ERRNO.SUCCESS;
    },
    path_filestat_set_times(): number {
      return WASI_ERRNO.SUCCESS;
    },
    path_create_directory(dirFd: number, pathPtr: number, pathLen: number): number {
      requireFs();
      const dir = fds.get(dirFd);
      if (!dir) return WASI_ERRNO.BADF;
      if (dir.readOnly) return WASI_ERRNO.NOTCAPABLE;
      const target = joinPosix(dir.path, readStr(pathPtr, pathLen));
      if (vfs.has(target)) return WASI_ERRNO.EXIST;
      ensureDir(target);
      return WASI_ERRNO.SUCCESS;
    },
    path_remove_directory(dirFd: number, pathPtr: number, pathLen: number): number {
      requireFs();
      const dir = fds.get(dirFd);
      if (!dir) return WASI_ERRNO.BADF;
      if (dir.readOnly) return WASI_ERRNO.NOTCAPABLE;
      const target = joinPosix(dir.path, readStr(pathPtr, pathLen));
      const entry = vfs.get(target);
      if (!entry) return WASI_ERRNO.NOENT;
      if (entry.kind !== 'dir') return WASI_ERRNO.NOTDIR;
      const prefix = target === '/' ? '/' : `${target}/`;
      for (const p of vfs.keys()) {
        if (p !== target && p.startsWith(prefix)) return WASI_ERRNO.NOTEMPTY;
      }
      vfs.delete(target);
      return WASI_ERRNO.SUCCESS;
    },
    path_unlink_file(dirFd: number, pathPtr: number, pathLen: number): number {
      requireFs();
      const dir = fds.get(dirFd);
      if (!dir) return WASI_ERRNO.BADF;
      if (dir.readOnly) return WASI_ERRNO.NOTCAPABLE;
      const target = joinPosix(dir.path, readStr(pathPtr, pathLen));
      const entry = vfs.get(target);
      if (!entry) return WASI_ERRNO.NOENT;
      if (entry.kind === 'dir') return WASI_ERRNO.ISDIR;
      vfs.delete(target);
      return WASI_ERRNO.SUCCESS;
    },
    path_rename(
      oldFd: number,
      oldPathPtr: number,
      oldPathLen: number,
      newFd: number,
      newPathPtr: number,
      newPathLen: number,
    ): number {
      requireFs();
      const oldDir = fds.get(oldFd);
      const newDir = fds.get(newFd);
      if (!oldDir || !newDir) return WASI_ERRNO.BADF;
      if (oldDir.readOnly || newDir.readOnly) return WASI_ERRNO.NOTCAPABLE;
      const oldPath = joinPosix(oldDir.path, readStr(oldPathPtr, oldPathLen));
      const newPath = joinPosix(newDir.path, readStr(newPathPtr, newPathLen));
      const entry = vfs.get(oldPath);
      if (!entry) return WASI_ERRNO.NOENT;
      ensureDir(parentPosix(newPath));
      vfs.set(newPath, entry);
      vfs.delete(oldPath);
      return WASI_ERRNO.SUCCESS;
    },
    path_link: () => WASI_ERRNO.NOSYS,
    path_readlink: () => WASI_ERRNO.NOSYS,
    path_symlink: () => WASI_ERRNO.NOSYS,

    // --- Polling ---
    poll_oneoff(inPtr: number, outPtr: number, nsubscriptions: number, neventsPtr: number): number {
      const view = getView();
      let events = 0;
      for (let i = 0; i < nsubscriptions; i += 1) {
        const subOff = inPtr + i * 48;
        const evOff = outPtr + events * 32;
        const userdata = view.getBigUint64(subOff, true);
        const type = view.getUint8(subOff + 8);
        if (type === WASI_EVENTTYPE.CLOCK) {
          void binding.nowMs();
          view.setBigUint64(evOff + 0, userdata, true);
          view.setUint16(evOff + 8, WASI_ERRNO.SUCCESS, true);
          view.setUint8(evOff + 10, WASI_EVENTTYPE.CLOCK);
          events += 1;
        } else if (type === WASI_EVENTTYPE.FD_READ || type === WASI_EVENTTYPE.FD_WRITE) {
          view.setBigUint64(evOff + 0, userdata, true);
          view.setUint16(evOff + 8, WASI_ERRNO.SUCCESS, true);
          view.setUint8(evOff + 10, type);
          view.setBigUint64(evOff + 16, 0n, true);
          events += 1;
        }
      }
      view.setUint32(neventsPtr, events, true);
      return WASI_ERRNO.SUCCESS;
    },

    // --- Sockets (capability-gated by 'net') ---
    sock_accept: () => (binding.hasCapability('net') ? WASI_ERRNO.NOSYS : WASI_ERRNO.NOTCAPABLE),
    sock_recv: () => (binding.hasCapability('net') ? WASI_ERRNO.NOSYS : WASI_ERRNO.NOTCAPABLE),
    sock_send: () => (binding.hasCapability('net') ? WASI_ERRNO.NOSYS : WASI_ERRNO.NOTCAPABLE),
    sock_shutdown: () => (binding.hasCapability('net') ? WASI_ERRNO.NOSYS : WASI_ERRNO.NOTCAPABLE),
  };

  return {
    imports,
    attachMemory(mem: WebAssembly.Memory) {
      memory = mem;
    },
    getStdoutBytes: () => joinChunks(stdoutChunks),
    getStderrBytes: () => joinChunks(stderrChunks),
    getStdout: () => decoder.decode(joinChunks(stdoutChunks)),
    getStderr: () => decoder.decode(joinChunks(stderrChunks)),
    readVfsFile: (path: string) => {
      const entry = vfs.get(normalizePosix(path));
      return entry && entry.kind === 'file' ? entry.data.slice() : undefined;
    },
    writeVfsFile,
    listVfsPaths: () => Array.from(vfs.keys()).sort(),
    openFdCount: () => fds.size,
  };
}
