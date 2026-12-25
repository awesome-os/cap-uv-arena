# @awesome-os/cap-uv-arena

Capability package (`io.github.awesome-os.cap-uv-arena`) providing an arena-backed out-of-order ring proactor for the Awesome-OS runtime plane.

## Scope

### Phase 1 (Current)
- Pure JavaScript / TypeScript (`SharedArrayBuffer` + `Atomics`) out-of-order ring proactor (`./arena-loop`)
- Deterministic virtual clock (`./clock`)
- Per-chain linking semantics for ordered submission pipelines inside the out-of-order ring
- C11 ABI header (`stealify_b8g_abi.h`) defining the shared ring layout and contract
- Capability-gated loader interface for `stealify-b8g.node` (`./addon-binding`)

### Phase 2 (Planned)
- Real OS `io_uring` (Linux) and `IOCP` (Windows) native `stealify-b8g.node` addon compilation and binding

## Exports

- `.` — `./src/index.mts`
- `./capability` — `./src/capability.mts`
- `./clock` — `./src/clock.mts`
- `./arena-loop` — `./src/arena-loop.mts`
- `./addon-binding` — `./src/addon-binding.mts`

## Requirements

- Node.js `>=24`

## Scripts

```sh
npm test
```

## License

Apache-2.0
