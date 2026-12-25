/**
 * @file src/native/stealify_b8g_ring.h
 * @brief Internal C11 API for the stealify-b8g ring proactor backed by
 *        `src/stealify_b8g_abi.h`.
 */

#ifndef STEALIFY_B8G_RING_H
#define STEALIFY_B8G_RING_H

#include <stddef.h>
#include <stdint.h>

#include "../stealify_b8g_abi.h"

#ifdef __cplusplus
extern "C" {
#endif

/** Maximum concurrently tracked ordered chains per ring instance. */
#define STEALIFY_MAX_CHAINS 64u

/** Negative errno-style result codes returned in StealifyCqEntry.result. */
#define STEALIFY_ERR_PERM   (-1)
#define STEALIFY_ERR_INVAL  (-22)
#define STEALIFY_ERR_NOSPC  (-28)
#define STEALIFY_ERR_CANCEL (-125)

/** Tracks ordering and failure propagation for a single chain_id > 0. */
typedef struct StealifyChainState {
  uint32_t active;
  uint32_t chain_id;
  uint32_t next_seq;
  uint32_t failed;
} StealifyChainState;

/** Platform backend state (Windows IOCP uses a real kernel handle when opened). */
typedef struct StealifyBackendState {
  void*    os_handle;
  uint32_t kind;             /* 1=win32-iocp, 2=linux-io_uring-stub, 3=macos-kqueue-stub, 0=generic-sync-stub */
  uint32_t initialized;
  uint32_t is_native_kernel; /* 1 when real OS kernel queue handle succeeded, 0 otherwise */
  uint64_t ops_dispatched;
} StealifyBackendState;

/** Ring proactor instance operating over caller-owned shared ring buffers. */
typedef struct StealifyRing {
  StealifyRingHeader*  header;
  StealifySqEntry*     sq;
  StealifyCqEntry*     cq;
  uint32_t             capacity;
  uint32_t             mask;
  StealifyChainState   chains[STEALIFY_MAX_CHAINS];
  StealifyBackendState backend;
  uint64_t             submitted_total;
  uint64_t             completed_total;
  uint64_t             deferred_total;
} StealifyRing;

/** Returns a static string identifying the compiled platform backend hook. */
const char* stealify_ring_backend_name(void);

/**
 * Returns 1 if OS kernel queue calls (IOCP / io_uring / kqueue) are wired
 * for this platform target, or 0 if the backend is a synchronous stub hook.
 */
int stealify_ring_backend_is_native_kernel(void);

/**
 * Returns the active backend name for a live ring instance. Reports
 * "win32-iocp" ONLY when the real Windows IOCP handle succeeded.
 */
const char* stealify_ring_instance_backend_name(const StealifyRing* ring);

/**
 * Returns 1 ONLY when `ring` holds an open, real OS kernel queue handle,
 * or 0 if closed or running on a synchronous stub fallback.
 */
int stealify_ring_instance_is_native_kernel(const StealifyRing* ring);

/**
 * Initializes a ring proactor over caller-owned `header`, `sq`, and `cq`.
 * `capacity` must be a power of two >= 2.
 * Returns 0 on success, or negative STEALIFY_ERR_* on invalid arguments.
 */
int stealify_ring_init(
    StealifyRing*       ring,
    StealifyRingHeader* header,
    StealifySqEntry*    sq,
    StealifyCqEntry*    cq,
    uint32_t            capacity,
    uint32_t            capability_mask,
    uint32_t            commit_mode);

/**
 * Enqueues one submission entry into SQ using atomic-friendly tail updates.
 * Returns 0 on success (writing slot index/sequence to `out_seq` if non-NULL),
 * or STEALIFY_ERR_NOSPC when the submission queue is full.
 */
int stealify_ring_submit(
    StealifyRing*          ring,
    const StealifySqEntry* entry,
    uint32_t*              out_seq);

/**
 * Processes pending SQ entries respecting capability masks and per-chain
 * ordering. Chained entries arriving out of sequence remain deferred until
 * their predecessor sequence completes.
 * Returns the number of completions appended to CQ, or negative on error.
 */
int stealify_ring_process_sq(StealifyRing* ring, uint64_t now_ns);

/**
 * Drains up to `max_entries` ready completions from CQ into `out_entries`
 * using atomic-friendly head updates.
 * Returns the number of drained entries.
 */
uint32_t stealify_ring_drain(
    StealifyRing*    ring,
    StealifyCqEntry* out_entries,
    uint32_t         max_entries);

/** Releases platform backend hook state. Safe to call multiple times. */
void stealify_ring_close(StealifyRing* ring);

#ifdef __cplusplus
} /* extern "C" */
#endif

#endif /* STEALIFY_B8G_RING_H */
