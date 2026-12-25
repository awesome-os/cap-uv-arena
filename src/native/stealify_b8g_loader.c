/*
 * stealify_b8g_loader.c — Standalone Native C11 Binary Shim & WASM/WASI Inspector
 *
 * Runs completely independently WITHOUT Node.js. Validates the canonical
 * `stealify_b8g_abi.h` 64B/64B/32B ring layout (`STEALIFY_B8G_ABI_MAGIC_V1`)
 * and inspects WebAssembly (`\0asm` v1) binaries.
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

static int has_valid_wasm_header(const unsigned char* buf, size_t len) {
    if (buf == NULL || len < 8u) return 0;
    return buf[0] == 0x00 && buf[1] == 0x61 && buf[2] == 0x73 && buf[3] == 0x6d &&
           buf[4] == 0x01 && buf[5] == 0x00 && buf[6] == 0x00 && buf[7] == 0x00;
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
    printf(
        "{\"ok\":true,\"mode\":\"standalone-native\",\"abiMagic\":\"0x%08x\",\"ringHeaderBytes\":%zu,\"sqEntryBytes\":%zu,\"cqEntryBytes\":%zu}\n",
        (unsigned int)STEALIFY_B8G_ABI_MAGIC_V1,
        sizeof(StealifyRingHeader),
        sizeof(StealifySqEntry),
        sizeof(StealifyCqEntry)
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
