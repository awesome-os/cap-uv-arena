/*
 * stealify_b8g_loader.c — Standalone Native C11 Binary Shim & WASM/WASI Inspector
 *
 * Runs completely independently WITHOUT Node.js. Validates the canonical
 * `stealify_b8g_abi.h` 64B/64B/32B ring layout (`STEALIFY_B8G_ABI_MAGIC_V1`),
 * exercises the `stealify_b8g_ring.c` submit/process/drain pipeline (including
 * per-chain ordering and capability denial), and inspects WebAssembly (`\0asm` v1)
 * binaries.
 *
 * Usage:
 *   stealify-b8g-loader --selftest
 *   stealify-b8g-loader --inspect <module.wasm>
 */

#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "../stealify_b8g_abi.h"
#include "stealify_b8g_ring.h"

#define SELFTEST_RING_CAP 16u

static int has_valid_wasm_header(const unsigned char* buf, size_t len) {
    if (buf == NULL || len < 8u) return 0;
    return buf[0] == 0x00 && buf[1] == 0x61 && buf[2] == 0x73 && buf[3] == 0x6d &&
           buf[4] == 0x01 && buf[5] == 0x00 && buf[6] == 0x00 && buf[7] == 0x00;
}

static int run_ring_selftest(
    uint32_t*    out_submitted,
    uint32_t*    out_drained,
    const char** out_backend,
    int*         out_is_native_kernel) {
    StealifyRingHeader header;
    StealifySqEntry sq[SELFTEST_RING_CAP];
    StealifyCqEntry cq[SELFTEST_RING_CAP];
    StealifyRing ring;

    /* Grant TIMERS and ARENA, deliberately deny NET to test capability gating. */
    if (stealify_ring_init(
            &ring, &header, sq, cq, SELFTEST_RING_CAP,
            CAP_TIMERS | CAP_ARENA, STEALIFY_COMMIT_PER_OP) != 0) {
        return 10;
    }

    uint32_t submitted = 0u;
    uint32_t seq = 0u;

    /* 1. Out-of-sequence chained op (chain 1, seq 1) must be deferred until seq 0. */
    StealifySqEntry op_chain_1;
    memset(&op_chain_1, 0, sizeof(op_chain_1));
    op_chain_1.opcode = STEALIFY_OP_TIMER;
    op_chain_1.flags = STEALIFY_SQ_FLAG_CHAIN;
    op_chain_1.capability = CAP_TIMERS;
    op_chain_1.chain_id = 1u;
    op_chain_1.seq_in_chain = 1u;
    op_chain_1.user_data = UINT64_C(102);
    if (stealify_ring_submit(&ring, &op_chain_1, &seq) != 0) return 11;
    submitted++;

    /* 2. Unchained op (chain 0) executes immediately out-of-order. */
    StealifySqEntry op_ooo;
    memset(&op_ooo, 0, sizeof(op_ooo));
    op_ooo.opcode = STEALIFY_OP_NOP;
    op_ooo.capability = CAP_ARENA;
    op_ooo.user_data = UINT64_C(201);
    if (stealify_ring_submit(&ring, &op_ooo, &seq) != 0) return 12;
    submitted++;

    /* 3. Denied capability op (CAP_NET not granted) must return STEALIFY_ERR_PERM. */
    StealifySqEntry op_denied;
    memset(&op_denied, 0, sizeof(op_denied));
    op_denied.opcode = STEALIFY_OP_NET_SEND;
    op_denied.capability = CAP_NET;
    op_denied.length = 64u;
    op_denied.user_data = UINT64_C(301);
    if (stealify_ring_submit(&ring, &op_denied, &seq) != 0) return 13;
    submitted++;

    /* Pass 1: op_chain_1 deferred; op_ooo + op_denied complete. */
    int c1 = stealify_ring_process_sq(&ring, UINT64_C(1000));
    if (c1 != 2) {
        stealify_ring_close(&ring);
        return 14;
    }

    /* 4. Now submit chain 1 seq 0 to unblock seq 1. */
    StealifySqEntry op_chain_0;
    memset(&op_chain_0, 0, sizeof(op_chain_0));
    op_chain_0.opcode = STEALIFY_OP_ARENA_ALLOC;
    op_chain_0.flags = STEALIFY_SQ_FLAG_CHAIN;
    op_chain_0.capability = CAP_ARENA;
    op_chain_0.chain_id = 1u;
    op_chain_0.seq_in_chain = 0u;
    op_chain_0.user_data = UINT64_C(101);
    if (stealify_ring_submit(&ring, &op_chain_0, &seq) != 0) return 15;
    submitted++;

    /* Pass 2 + 3: seq 0 completes first, unblocking deferred seq 1. */
    int c2 = stealify_ring_process_sq(&ring, UINT64_C(2000));
    int c3 = stealify_ring_process_sq(&ring, UINT64_C(3000));
    if ((c2 + c3) != 2) {
        stealify_ring_close(&ring);
        return 16;
    }

    StealifyCqEntry out[SELFTEST_RING_CAP];
    uint32_t drained = stealify_ring_drain(&ring, out, SELFTEST_RING_CAP);
    const char* active_backend = stealify_ring_instance_backend_name(&ring);
    int active_native = stealify_ring_instance_is_native_kernel(&ring);
    stealify_ring_close(&ring);

    if (drained != 4u) return 17;
    if (out[0].user_data != UINT64_C(201) || out[0].result != 0) return 18;
    if (out[1].user_data != UINT64_C(301) || out[1].result != STEALIFY_ERR_PERM) return 19;
    if (out[2].user_data != UINT64_C(101) || out[2].result != 0) return 20;
    if (out[3].user_data != UINT64_C(102) || out[3].result != 0) return 21;

    *out_submitted = submitted;
    *out_drained = drained;
    *out_backend = active_backend;
    *out_is_native_kernel = active_native;
    return 0;
}

static int run_selftest(void) {
    unsigned char minimal_wasm[8] = { 0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00 };
    if (!has_valid_wasm_header(minimal_wasm, sizeof(minimal_wasm))) {
        fprintf(stderr, "FAIL: wasm header check failed\n");
        return 1;
    }
    unsigned char bad_wasm[8] = { 0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00 };
    if (has_valid_wasm_header(bad_wasm, sizeof(bad_wasm))) {
        fprintf(stderr, "FAIL: bad header must be rejected\n");
        return 2;
    }

    uint32_t submitted = 0u;
    uint32_t drained = 0u;
    const char* backend_name = "unknown";
    int is_native_kernel = 0;
    int ring_rc = run_ring_selftest(&submitted, &drained, &backend_name, &is_native_kernel);
    if (ring_rc != 0) {
        fprintf(stderr, "FAIL: ring selftest failed with code %d\n", ring_rc);
        return ring_rc;
    }

    printf(
        "{\"ok\":true,\"mode\":\"standalone-native\",\"abiMagic\":\"0x%08x\","
        "\"ringHeaderBytes\":%zu,\"sqEntryBytes\":%zu,\"cqEntryBytes\":%zu,"
        "\"ringSelftest\":true,\"submitted\":%u,\"drained\":%u,"
        "\"backend\":\"%s\",\"nativeKernelQueue\":%s}\n",
        (unsigned int)STEALIFY_B8G_ABI_MAGIC_V1,
        sizeof(StealifyRingHeader),
        sizeof(StealifySqEntry),
        sizeof(StealifyCqEntry),
        submitted,
        drained,
        backend_name,
        is_native_kernel ? "true" : "false"
    );
    return 0;
}

static int run_inspect(const char* path) {
    FILE* f = fopen(path, "rb");
    if (!f) {
        fprintf(stderr, "{\"ok\":false,\"error\":\"cannot open file\"}\n");
        return 3;
    }
    unsigned char hdr[8];
    size_t got = fread(hdr, 1, sizeof(hdr), f);
    fseek(f, 0, SEEK_END);
    long total = ftell(f);
    fclose(f);

    int valid = has_valid_wasm_header(hdr, got);
    printf(
        "{\"ok\":%s,\"abiMagic\":\"0x%08x\",\"bytes\":%ld,\"wasmVersion\":%d}\n",
        valid ? "true" : "false",
        (unsigned int)STEALIFY_B8G_ABI_MAGIC_V1,
        total,
        valid ? 1 : 0
    );
    return valid ? 0 : 4;
}

int main(int argc, char** argv) {
    if (argc < 2 || strcmp(argv[1], "--selftest") == 0) {
        return run_selftest();
    }
    if (strcmp(argv[1], "--inspect") == 0 && argc >= 3) {
        return run_inspect(argv[2]);
    }
    fprintf(stderr, "Usage: stealify-b8g-loader [--selftest | --inspect <file.wasm>]\n");
    return 2;
}
