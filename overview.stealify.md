# Sovereign Notebook: `@awesome-os/cap-uv-arena`

| Field | Value |
| --- | --- |
| **URN** | `urn:b8g:nb:awesome-os/cap-uv-arena` |
| **Package** | `@awesome-os/cap-uv-arena` |
| **Capability ID** | `io.github.awesome-os.cap-uv-arena` |
| **SemVer-Triplet** | `0.0.0-t83251743.3d690ff6.517cde99.0` |
| **Commit** | `a6cd2eb` |
| **Default Profile** | `x86_64-v3-b8g_v1@dispatch` |
| **Companion Script** | [`overview.stealify.ts`](./overview.stealify.ts) |

This notebook is **100% standalone** (zero external imports from `infra`, zero npm dependencies). Run the executable counterpart directly:

```sh
node overview.stealify.ts
```

## 1. Phase 1 Out-of-Order Ring Proactor

- Backed by a `SharedArrayBuffer` with `Atomics`-synchronized indices.
- Fixed ABI v1 geometry matching [`src/stealify_b8g_abi.h`](./src/stealify_b8g_abi.h):
  - **Magic:** `0x31473842` (`'B8G1'` little-endian)
  - **Header:** `64` bytes
  - **Submission Queue (SQ) entry:** `64` bytes
  - **Completion Queue (CQ) entry:** `32` bytes
- **Per-chain linking:** Operations sharing a non-zero `chainId` execute in FIFO order while independent chains and unlinked ops (`chainId === 0`) complete out-of-order.
- **Deterministic virtual clock** (`./clock`) enables repeatable scheduling and offline testing.
- **Capability bitmask:** `timers (1<<0)`, `fs (1<<1)`, `net (1<<2)`, `pipes (1<<3)`, `process (1<<4)`, `clock (1<<5)`, `arena (1<<6)`.

## 2. WASI Preview 1 & Unified Entrypoint

- `./wasi-preview1` implements the `wasi_snapshot_preview1` host surface on top of the arena ring and capability gates.
- `./wasi-loader` loads and validates WebAssembly modules.
- `./unified-entry` provides a single host entrypoint compatible with `@awesome-os/cap-b8g-wasi-web`.

## 3. Native C11 Ring & Real Windows `win32-iocp` Backend

- `src/native/stealify_b8g_ring.h` / `stealify_b8g_ring.c` — C11 ring proactor implementation.
- `src/native/stealify_b8g_loader.c` — standalone native binary (`stealify-b8g-loader.exe` / `stealify-b8g-loader`) supporting `--selftest` without Node.js.
- `src/native/stealify_b8g_node.c` — Node-API addon wrapper (`stealify-b8g.node`).
- `scripts/build-native.mts` — Clang build harness producing the standalone binary.
- On **Windows (`win32`)**, the native ring runs against a real **`win32-iocp`** kernel I/O completion port (`nativeKernelQueue: true`). On other platforms it currently uses a stub backend (`nativeKernelQueue: false`).

## 4. Public Exports

- `.` — `./src/index.mts`
- `./capability` — `./src/capability.mts`
- `./clock` — `./src/clock.mts`
- `./arena-loop` — `./src/arena-loop.mts`
- `./addon-binding` — `./src/addon-binding.mts`
- `./wasi-preview1` — `./src/wasi-preview1.mts`
- `./wasi-loader` — `./src/wasi-loader.mts`
- `./unified-entry` — `./src/unified-entry.mts`

## 5. Verification

```sh
npm test
```

Runs `node --test tests/*.test.mts` (23 tests across `addon-binding`, `arena-loop`, `native-ring`, `wasi-loader`, and `wasi-preview1`).
