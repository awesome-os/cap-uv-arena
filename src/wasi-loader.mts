/**
 * @file src/wasi-loader.mts
 * @description Zero-dependency `wasi_snapshot_preview1` WebAssembly loader
 * routed strictly through `StealifyB8gBinding` capabilities.
 *
 * Works both inside Node (via the `stealify-b8g.node` binding or `SharedArrayBuffer`
 * fallback) and with deterministic `VirtualClock` replay.
 *
 * Zero npm dependencies, erasableSyntaxOnly TypeScript (.mts).
 */
import type { StealifyB8gBinding } from './addon-binding.mts';

export const WASM_MAGIC = new Uint8Array([0x00, 0x61, 0x73, 0x6d]);
export const WASM_VERSION_1 = new Uint8Array([0x01, 0x00, 0x00, 0x00]);

export interface WasiRunOptions {
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly entryExport?: string;
}

export interface WasiRunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly backendKind: StealifyB8gBinding['backendKind'];
}

class WasiExitSignal extends Error {
  readonly exitCode: number;
  constructor(exitCode: number) {
    super(`WASI proc_exit(${exitCode})`);
    this.exitCode = exitCode;
  }
}

export function isValidWasmHeader(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 8) return false;
  for (let i = 0; i < 4; i += 1) {
    if (bytes[i] !== WASM_MAGIC[i]) return false;
    if (bytes[i + 4] !== WASM_VERSION_1[i]) return false;
  }
  return true;
}

/**
 * Instantiates and executes a WASI Preview 1 WebAssembly module using
 * `binding` for all capability-gated host calls (`clock_time_get`, `fd_write`,
 * `proc_exit`, `args_*`, `environ_*`).
 */
export async function runWasiModule(
  wasmBytes: Uint8Array,
  binding: StealifyB8gBinding,
  options: WasiRunOptions = {},
): Promise<WasiRunResult> {
  if (!isValidWasmHeader(wasmBytes)) {
    throw new Error('Invalid WebAssembly binary header (expected \\0asm v1).');
  }

  const args = options.args ?? ['stealify-b8g'];
  const envEntries = Object.entries(options.env ?? {}).map(([k, v]) => `${k}=${v}`);
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  const argBufs = args.map((a) => encoder.encode(`${a}\0`));
  const envBufs = envEntries.map((e) => encoder.encode(`${e}\0`));
  const argTotalBytes = argBufs.reduce((acc, b) => acc + b.byteLength, 0);
  const envTotalBytes = envBufs.reduce((acc, b) => acc + b.byteLength, 0);

  const stdoutChunks: Uint8Array[] = [];
  const stderrChunks: Uint8Array[] = [];
  let memory: WebAssembly.Memory | null = null;

  const getView = () => {
    if (!memory) throw new Error('WASI guest did not export "memory".');
    return new DataView(memory.buffer);
  };

  const getBytes = () => {
    if (!memory) throw new Error('WASI guest did not export "memory".');
    return new Uint8Array(memory.buffer);
  };

  const wasiImports: WebAssembly.ModuleImports = {
    args_sizes_get(argcPtr: number, argvBufSizePtr: number): number {
      const view = getView();
      view.setUint32(argcPtr, argBufs.length, true);
      view.setUint32(argvBufSizePtr, argTotalBytes, true);
      return 0;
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
      return 0;
    },
    environ_sizes_get(countPtr: number, bufSizePtr: number): number {
      const view = getView();
      view.setUint32(countPtr, envBufs.length, true);
      view.setUint32(bufSizePtr, envTotalBytes, true);
      return 0;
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
      return 0;
    },
    clock_time_get(_clockId: number, _precision: bigint, timePtr: number): number {
      // Strictly gated by binding 'clock' capability (throws CapabilityDeniedError if denied)
      const ms = binding.nowMs();
      const ns = BigInt(Math.max(0, Math.round(ms * 1_000_000)));
      const view = getView();
      view.setBigUint64(timePtr, ns, true);
      return 0;
    },
    fd_write(fd: number, iovsPtr: number, iovsLen: number, nwrittenPtr: number): number {
      if (!binding.hasCapability('fs')) {
        // Trigger canonical CapabilityDeniedError through binding
        binding.submit({ moduleId: 2, op: 1, userData: 0n });
      }
      const view = getView();
      const mem = getBytes();
      let written = 0;
      for (let i = 0; i < iovsLen; i += 1) {
        const ptr = view.getUint32(iovsPtr + i * 8, true);
        const len = view.getUint32(iovsPtr + i * 8 + 4, true);
        const chunk = mem.slice(ptr, ptr + len);
        if (fd === 1) stdoutChunks.push(chunk);
        else if (fd === 2) stderrChunks.push(chunk);
        written += len;
      }
      view.setUint32(nwrittenPtr, written, true);
      return 0;
    },
    proc_exit(code: number): never {
      throw new WasiExitSignal(code >>> 0);
    },
  };

  const module = await WebAssembly.compile(wasmBytes as BufferSource);
  const instance = await WebAssembly.instantiate(module, {
    wasi_snapshot_preview1: wasiImports,
  });

  const memExport = instance.exports.memory;
  if (memExport instanceof WebAssembly.Memory) {
    memory = memExport;
  }

  const entryName = options.entryExport ?? '_start';
  const entry = instance.exports[entryName];
  if (typeof entry !== 'function') {
    throw new Error(`WASI module missing function export "${entryName}".`);
  }

  let exitCode = 0;
  try {
    (entry as () => void)();
  } catch (err) {
    if (err instanceof WasiExitSignal) {
      exitCode = err.exitCode;
    } else {
      throw err;
    }
  }

  const joinChunks = (chunks: Uint8Array[]) => {
    const total = chunks.reduce((a, c) => a + c.byteLength, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      out.set(c, offset);
      offset += c.byteLength;
    }
    return decoder.decode(out);
  };

  return {
    exitCode,
    stdout: joinChunks(stdoutChunks),
    stderr: joinChunks(stderrChunks),
    backendKind: binding.backendKind,
  };
}
