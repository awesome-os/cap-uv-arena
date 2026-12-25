/**
 * @file src/unified-entry.mts
 * @description Unified B8G/WASI entrypoint schema for:
 *   - `platform(compileroptimizertarget)-os-arch` target tuples
 *   - SemVer-Triplet references (`0.0.0-t<abi>.<sig>.<impl>.<patch>`)
 *   - Portable declarations, code, assets, and references across Node,
 *     `b8g-wasi-web` (browser/worker), and native C11 shims.
 *
 * ZERO `node:*` imports — directly reusable by `b8g-wasi-web`.
 */
import type { StealifyB8gBinding } from './addon-binding.mts';
import {
  createWasiPreview1Instance,
  WasiExitSignal,
  type WasiPreopenConfig,
  type WasiPreview1Instance,
  type WasiPreview1Options,
} from './wasi-preview1.mts';

/**
 * Canonical target tuple:
 *   `<platform>(<compilerOptimizerTarget>)-<os>-<arch>`
 *
 * Examples:
 *   - `linux(znver4-lto)-linux-x86_64`
 *   - `windows(v3-dispatch)-windows-x86_64`
 *   - `web(wasm32-simd)-wasi-wasm32`
 */
export interface TargetTuple {
  readonly platform: string;
  readonly compilerOptimizerTarget: string;
  readonly os: string;
  readonly arch: string;
}

export interface SemVerTriplet {
  readonly base: string;
  readonly abi: string;
  readonly signature: string;
  readonly impl: string;
  readonly patch: number;
}

const TARGET_TUPLE_RE = /^([a-z0-9_]+)\(([a-z0-9._+-]+)\)-([a-z0-9_]+)-([a-z0-9_]+)$/;
const SEMVER_TRIPLET_RE =
  /^(\d+\.\d+\.\d+)-t([0-9a-f]{8})\.([0-9a-f]{8})\.([0-9a-f]{8})\.(\d+)$/;

export function formatTargetTuple(tuple: TargetTuple): string {
  return `${tuple.platform}(${tuple.compilerOptimizerTarget})-${tuple.os}-${tuple.arch}`;
}

export function parseTargetTuple(raw: string): TargetTuple {
  const m = TARGET_TUPLE_RE.exec(raw.trim());
  if (!m) {
    throw new Error(
      `Invalid target tuple "${raw}" (expected "<platform>(<optimizer>)-<os>-<arch>").`,
    );
  }
  return {
    platform: m[1],
    compilerOptimizerTarget: m[2],
    os: m[3],
    arch: m[4],
  };
}

export function parseSemVerTriplet(version: string): SemVerTriplet {
  const m = SEMVER_TRIPLET_RE.exec(version.trim());
  if (!m) {
    throw new Error(
      `Invalid SemVer-Triplet "${version}" (expected "X.Y.Z-t<abi8>.<sig8>.<impl8>.<patch>").`,
    );
  }
  return {
    base: m[1],
    abi: m[2],
    signature: m[3],
    impl: m[4],
    patch: Number(m[5]),
  };
}

export interface B8gAssetReference {
  readonly id: string;
  readonly triplet: string;
  readonly guestPath: string;
  readonly kind: 'declaration' | 'code' | 'asset' | 'reference';
  readonly data: Uint8Array | string;
}

export interface UnifiedWasiEntrypointOptions extends WasiPreview1Options {
  /** Target tuple for this execution context (e.g. `web(wasm32-simd)-wasi-wasm32`). */
  readonly targetTuple?: string;
  /** Optional SemVer-Triplet for the root module. */
  readonly moduleTriplet?: string;
  /** Declarations, code, assets, and references mounted into the unified VFS. */
  readonly references?: readonly B8gAssetReference[];
}

export interface UnifiedWasiEntrypoint {
  readonly targetTuple: TargetTuple;
  readonly moduleTriplet: SemVerTriplet | null;
  readonly backendKind: StealifyB8gBinding['backendKind'];
  readonly wasi: WasiPreview1Instance;
  readonly references: readonly Omit<B8gAssetReference, 'data'>[];
  instantiateAndRun(
    wasmBytes: Uint8Array,
    entryExport?: string,
  ): Promise<{
    exitCode: number;
    stdout: string;
    stderr: string;
    backendKind: StealifyB8gBinding['backendKind'];
    targetTuple: string;
  }>;
}

/**
 * Single unified WASI entrypoint shared by Node (`stealify-b8g.node` / SAB ring)
 * and `b8g-wasi-web`. Takes over declarations, code, assets, and references
 * inside the capability-gated in-memory VFS.
 */
export function createUnifiedWasiEntrypoint(
  binding: StealifyB8gBinding,
  options: UnifiedWasiEntrypointOptions = {},
): UnifiedWasiEntrypoint {
  const tupleStr =
    options.targetTuple ??
    (binding.backendKind === 'native-addon'
      ? 'native(v3-dispatch)-host-native'
      : 'node(sab-ring)-wasi-wasm32');
  const targetTuple = parseTargetTuple(tupleStr);
  const moduleTriplet =
    options.moduleTriplet !== undefined ? parseSemVerTriplet(options.moduleTriplet) : null;

  const refList = options.references ?? [];
  const mergedPreopens: WasiPreopenConfig[] = [...(options.preopens ?? [])];
  if (refList.length > 0) {
    const files: Record<string, Uint8Array | string> = {};
    for (const ref of refList) {
      // Validate every reference triplet up front
      parseSemVerTriplet(ref.triplet);
      files[ref.guestPath] = ref.data;
    }
    mergedPreopens.push({
      guestPath: '/b8g',
      files,
      readOnly: true,
    });
  }

  const wasi = createWasiPreview1Instance(binding, {
    ...options,
    preopens: mergedPreopens,
  });

  const referenceIndex = refList.map(({ data: _unused, ...meta }) => meta);

  async function instantiateAndRun(wasmBytes: Uint8Array, entryExport = '_start') {
    const mod = await WebAssembly.compile(wasmBytes as BufferSource);
    const instance = await WebAssembly.instantiate(mod, {
      wasi_snapshot_preview1: wasi.imports,
    });
    if (instance.exports.memory instanceof WebAssembly.Memory) {
      wasi.attachMemory(instance.exports.memory);
    }
    const entry = instance.exports[entryExport];
    if (typeof entry !== 'function') {
      throw new Error(`WASI module missing function export "${entryExport}".`);
    }
    let exitCode = 0;
    try {
      (entry as () => void)();
    } catch (err) {
      if (err instanceof WasiExitSignal) exitCode = err.exitCode;
      else throw err;
    }
    return {
      exitCode,
      stdout: wasi.getStdout(),
      stderr: wasi.getStderr(),
      backendKind: binding.backendKind,
      targetTuple: formatTargetTuple(targetTuple),
    };
  }

  return {
    targetTuple,
    moduleTriplet,
    backendKind: binding.backendKind,
    wasi,
    references: referenceIndex,
    instantiateAndRun,
  };
}
