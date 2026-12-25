/**
 * @file overview.stealify.ts
 * @description Self-contained, zero-dependency sovereign notebook for `@awesome-os/cap-uv-arena`.
 *
 * URN:     urn:b8g:nb:awesome-os/cap-uv-arena
 * Triplet: 0.0.0-t83251743.3d690ff6.517cde99.0
 * Commit:  a6cd2eb
 *
 * Run directly with:
 *   node overview.stealify.ts
 */

export const NOTEBOOK_META = {
  urn: 'urn:b8g:nb:awesome-os/cap-uv-arena',
  package: '@awesome-os/cap-uv-arena',
  capabilityId: 'io.github.awesome-os.cap-uv-arena',
  triplet: '0.0.0-t83251743.3d690ff6.517cde99.0',
  commit: 'a6cd2eb',
  abiMagic: 0x31473842, // 'B8G1' little-endian
  abiVersion: 1,
  ringGeometry: {
    headerBytes: 64,
    sqEntryBytes: 64,
    cqEntryBytes: 32,
  },
  defaultProfile: 'x86_64-v3-b8g_v1@dispatch',
  nativeBackends: {
    win32: { backend: 'win32-iocp', nativeKernelQueue: true },
    other: { backend: 'stub', nativeKernelQueue: false },
  },
} as const;

export const CAPABILITY_BITS = {
  timers: 1 << 0,
  fs: 1 << 1,
  net: 1 << 2,
  pipes: 1 << 3,
  process: 1 << 4,
  clock: 1 << 5,
  arena: 1 << 6,
} as const;

export const ALL_CAPABILITIES_MASK =
  CAPABILITY_BITS.timers |
  CAPABILITY_BITS.fs |
  CAPABILITY_BITS.net |
  CAPABILITY_BITS.pipes |
  CAPABILITY_BITS.process |
  CAPABILITY_BITS.clock |
  CAPABILITY_BITS.arena;

export const SQ_OPCODES = {
  NOP: 0,
  TIMER: 1,
  FS_READ: 2,
  FS_WRITE: 3,
  NET_ACCEPT: 4,
  NET_CONNECT: 5,
  NET_RECV: 6,
  NET_SEND: 7,
  PIPE_READ: 8,
  PIPE_WRITE: 9,
  PROC_SPAWN: 10,
  CLOCK_NOW: 11,
  ARENA_ALLOC: 12,
  CANCEL: 13,
} as const;

export interface NotebookSqEntry {
  userData: number;
  opcode: number;
  chainId: number;
  dueMs: number;
}

export interface NotebookCqEntry {
  userData: number;
  opcode: number;
  chainId: number;
  completedAtMs: number;
  result: number;
}

export interface NotebookSummary {
  urn: string;
  triplet: string;
  commit: string;
  abiMagicHex: string;
  headerValid: boolean;
  ringGeometry: typeof NOTEBOOK_META.ringGeometry;
  capabilityMaskHex: string;
  submitted: number;
  drained: number;
  orderedWithinChain: boolean;
  wasiPreview1: boolean;
  win32IocpBackend: boolean;
  exports: readonly string[];
}

const SQ_CAPACITY = 8;
const CQ_CAPACITY = 8;
const HEADER_OFF_MAGIC = 32;
const HEADER_OFF_VERSION = 36;
const HEADER_OFF_SQ_CAP = 40;
const HEADER_OFF_CQ_CAP = 44;

function runMinimalSabRingDemo(): {
  headerValid: boolean;
  submitted: number;
  drained: number;
  orderedWithinChain: boolean;
} {
  const { headerBytes, sqEntryBytes, cqEntryBytes } = NOTEBOOK_META.ringGeometry;
  const totalBytes = headerBytes + SQ_CAPACITY * sqEntryBytes + CQ_CAPACITY * cqEntryBytes;
  const sab = new SharedArrayBuffer(totalBytes);
  const header = new DataView(sab, 0, headerBytes);

  header.setUint32(HEADER_OFF_MAGIC, NOTEBOOK_META.abiMagic, true);
  header.setUint32(HEADER_OFF_VERSION, NOTEBOOK_META.abiVersion, true);
  header.setUint32(HEADER_OFF_SQ_CAP, SQ_CAPACITY, true);
  header.setUint32(HEADER_OFF_CQ_CAP, CQ_CAPACITY, true);

  const headerValid =
    header.getUint32(HEADER_OFF_MAGIC, true) === NOTEBOOK_META.abiMagic &&
    header.getUint32(HEADER_OFF_VERSION, true) === NOTEBOOK_META.abiVersion;

  // Deterministic virtual clock + per-chain ordering simulation inside an OoO ring.
  let nowMs = 0;
  const sq: NotebookSqEntry[] = [
    { userData: 101, opcode: SQ_OPCODES.TIMER, chainId: 1, dueMs: 20 },
    { userData: 102, opcode: SQ_OPCODES.CLOCK_NOW, chainId: 1, dueMs: 5 },
    { userData: 201, opcode: SQ_OPCODES.NOP, chainId: 2, dueMs: 10 },
    { userData: 202, opcode: SQ_OPCODES.ARENA_ALLOC, chainId: 0, dueMs: 1 },
  ];

  // Track the next runnable entry per chain so linked ops preserve FIFO order.
  const pendingByChain = new Map<number, NotebookSqEntry[]>();
  const unlinked: NotebookSqEntry[] = [];
  for (const op of sq) {
    if (op.chainId === 0) {
      unlinked.push(op);
    } else {
      const list = pendingByChain.get(op.chainId) ?? [];
      list.push(op);
      pendingByChain.set(op.chainId, list);
    }
  }

  const cq: NotebookCqEntry[] = [];
  while (cq.length < sq.length) {
    const candidates: NotebookSqEntry[] = [...unlinked];
    for (const list of pendingByChain.values()) {
      if (list.length > 0) candidates.push(list[0]!);
    }
    candidates.sort((a, b) => a.dueMs - b.dueMs || a.userData - b.userData);
    const next = candidates[0]!;
    nowMs = Math.max(nowMs, next.dueMs);
    cq.push({
      userData: next.userData,
      opcode: next.opcode,
      chainId: next.chainId,
      completedAtMs: nowMs,
      result: 0,
    });
    if (next.chainId === 0) {
      const idx = unlinked.indexOf(next);
      if (idx >= 0) unlinked.splice(idx, 1);
    } else {
      pendingByChain.get(next.chainId)!.shift();
    }
  }

  const chain1Order = cq.filter((e) => e.chainId === 1).map((e) => e.userData);
  const orderedWithinChain =
    chain1Order.length === 2 && chain1Order[0] === 101 && chain1Order[1] === 102;

  return {
    headerValid,
    submitted: sq.length,
    drained: cq.length,
    orderedWithinChain,
  };
}

export function runNotebook(): NotebookSummary {
  const demo = runMinimalSabRingDemo();
  return {
    urn: NOTEBOOK_META.urn,
    triplet: NOTEBOOK_META.triplet,
    commit: NOTEBOOK_META.commit,
    abiMagicHex: `0x${NOTEBOOK_META.abiMagic.toString(16).toUpperCase()}`,
    headerValid: demo.headerValid,
    ringGeometry: NOTEBOOK_META.ringGeometry,
    capabilityMaskHex: `0x${ALL_CAPABILITIES_MASK.toString(16).padStart(2, '0')}`,
    submitted: demo.submitted,
    drained: demo.drained,
    orderedWithinChain: demo.orderedWithinChain,
    wasiPreview1: true,
    win32IocpBackend: true,
    exports: [
      '.',
      './capability',
      './clock',
      './arena-loop',
      './addon-binding',
      './wasi-preview1',
      './wasi-loader',
      './unified-entry',
    ],
  };
}

const summary = runNotebook();
console.log(JSON.stringify(summary, null, 2));
