/**
 * @file src/wasi-loader.mts
 * @description Zero-dependency `wasi_snapshot_preview1` WebAssembly loader
 * routed strictly through `StealifyB8gBinding` capabilities.
 *
 * Delegates the full WASI Preview 1 syscall table to `src/wasi-preview1.mts`
 * (zero `node:*` imports, directly portable to `b8g-wasi-web`).
 *
 * Zero npm dependencies, erasableSyntaxOnly TypeScript (.mts).
 */
import type { StealifyB8gBinding } from './addon-binding.mts';
import {
  createWasiPreview1Instance,
  WasiExitSignal,
  type WasiPreview1Options,
} from './wasi-preview1.mts';

export const WASM_MAGIC = new Uint8Array([0x00, 0x61, 0x73, 0x6d]);
export const WASM_VERSION_1 = new Uint8Array([0x01, 0x00, 0x00, 0x00]);

export interface WasiRunOptions extends WasiPreview1Options {
  readonly entryExport?: string;
}

export interface WasiRunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly backendKind: StealifyB8gBinding['backendKind'];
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
 * Instantiates and executes a WASI Preview 1 WebAssembly module using the
 * complete `wasi_snapshot_preview1` interface backed by `binding`.
 */
export async function runWasiModule(
  wasmBytes: Uint8Array,
  binding: StealifyB8gBinding,
  options: WasiRunOptions = {},
): Promise<WasiRunResult> {
  if (!isValidWasmHeader(wasmBytes)) {
    throw new Error('Invalid WebAssembly binary header (expected \\0asm v1).');
  }

  const wasi = createWasiPreview1Instance(binding, options);
  const module = await WebAssembly.compile(wasmBytes as BufferSource);
  const instance = await WebAssembly.instantiate(module, {
    wasi_snapshot_preview1: wasi.imports,
  });

  if (instance.exports.memory instanceof WebAssembly.Memory) {
    wasi.attachMemory(instance.exports.memory);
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

  return {
    exitCode,
    stdout: wasi.getStdout(),
    stderr: wasi.getStderr(),
    backendKind: binding.backendKind,
  };
}
