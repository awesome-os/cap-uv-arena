/**
 * @file src/capability.mts
 * @description Native Capability facade (`io.github.awesome-os.cap-uv-arena`).
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CQ_ENTRY_BYTES,
  RING_HEADER_BYTES,
  SQ_ENTRY_BYTES,
  STEALIFY_B8G_ABI_MAGIC_V1,
  UV_CAPABILITIES,
  createArenaLoop,
  createMonotonicClock,
  createNodeShellShim,
  createStealifyB8gBinding,
  createUnifiedWasiEntrypoint,
  createVirtualClock,
  createWasiPreview1Instance,
  formatTargetTuple,
  isValidWasmHeader,
  parseSemVerTriplet,
  parseTargetTuple,
  runWasiModule,
} from './index.mts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

export const capabilityManifest = JSON.parse(
  readFileSync(join(root, 'manifest.json'), 'utf8'),
) as Record<string, unknown>;

export function createUvArenaCapability() {
  return {
    'uv.abiMagic': () => STEALIFY_B8G_ABI_MAGIC_V1,
    'uv.ringLayout': () => ({
      headerBytes: RING_HEADER_BYTES,
      sqEntryBytes: SQ_ENTRY_BYTES,
      cqEntryBytes: CQ_ENTRY_BYTES,
    }),
    'uv.capabilities': () => UV_CAPABILITIES,
    'uv.createMonotonicClock': createMonotonicClock,
    'uv.createVirtualClock': createVirtualClock,
    'uv.createArenaLoop': createArenaLoop,
    'uv.createBinding': createStealifyB8gBinding,
    'uv.createNodeShellShim': createNodeShellShim,
    'uv.isValidWasmHeader': isValidWasmHeader,
    'uv.createWasiPreview1': createWasiPreview1Instance,
    'uv.createUnifiedEntrypoint': createUnifiedWasiEntrypoint,
    'uv.parseTargetTuple': parseTargetTuple,
    'uv.formatTargetTuple': formatTargetTuple,
    'uv.parseSemVerTriplet': parseSemVerTriplet,
    'uv.runWasiModule': runWasiModule,
  };
}
