/**
 * @file src/stealify_b8g_abi.h
 * @brief Pure C11 ABI contract for the stealify-b8g.node SharedArrayBuffer ring.
 *
 * Defines fixed-size, naturally aligned submission/completion ring structures,
 * capability bitmasks, and compile-time size assertions shared between the
 * JavaScript/TypeScript proactor shell and the optional native addon.
 */

#ifndef STEALIFY_B8G_ABI_H
#define STEALIFY_B8G_ABI_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/** Magic tag 'B8G1' (0x31, 0x47, 0x38, 0x42 little-endian) identifying ABI v1. */
#define STEALIFY_B8G_ABI_MAGIC_V1 UINT32_C(0x31473842)

/** Numeric ABI version paired with STEALIFY_B8G_ABI_MAGIC_V1. */
#define STEALIFY_B8G_ABI_VERSION_V1 UINT32_C(1)

/* -------------------------------------------------------------------------- */
/* Capability bitmask                                                         */
/* -------------------------------------------------------------------------- */

enum StealifyCapabilityBits {
  CAP_TIMERS  = (1u << 0),
  CAP_FS      = (1u << 1),
  CAP_NET     = (1u << 2),
  CAP_PIPES   = (1u << 3),
  CAP_PROCESS = (1u << 4),
  CAP_CLOCK   = (1u << 5),
  CAP_ARENA   = (1u << 6)
};

#define STEALIFY_CAP_ALL_MASK \
  (CAP_TIMERS | CAP_FS | CAP_NET | CAP_PIPES | CAP_PROCESS | CAP_CLOCK | CAP_ARENA)

/* -------------------------------------------------------------------------- */
/* Commit modes                                                               */
/* -------------------------------------------------------------------------- */

enum StealifyCommitMode {
  STEALIFY_COMMIT_PER_OP = 0u,
  STEALIFY_COMMIT_CHAIN  = 1u,
  STEALIFY_COMMIT_BATCH  = 2u
};

/* -------------------------------------------------------------------------- */
/* Submission queue opcodes                                                   */
/* -------------------------------------------------------------------------- */

enum StealifySqOpcode {
  STEALIFY_OP_NOP         = 0u,
  STEALIFY_OP_TIMER       = 1u,
  STEALIFY_OP_FS_READ     = 2u,
  STEALIFY_OP_FS_WRITE    = 3u,
  STEALIFY_OP_NET_ACCEPT  = 4u,
  STEALIFY_OP_NET_CONNECT = 5u,
  STEALIFY_OP_NET_RECV    = 6u,
  STEALIFY_OP_NET_SEND    = 7u,
  STEALIFY_OP_PIPE_READ   = 8u,
  STEALIFY_OP_PIPE_WRITE  = 9u,
  STEALIFY_OP_PROC_SPAWN  = 10u,
  STEALIFY_OP_CLOCK_NOW   = 11u,
  STEALIFY_OP_ARENA_ALLOC = 12u,
  STEALIFY_OP_CANCEL      = 13u
};

/* -------------------------------------------------------------------------- */
/* Entry & header flags                                                       */
/* -------------------------------------------------------------------------- */

enum StealifySqFlags {
  STEALIFY_SQ_FLAG_NONE      = 0u,
  STEALIFY_SQ_FLAG_CHAIN     = (1u << 0),
  STEALIFY_SQ_FLAG_SOFT_LINK = (1u << 1),
  STEALIFY_SQ_FLAG_HARD_LINK = (1u << 2)
};

enum StealifyCqFlags {
  STEALIFY_CQ_FLAG_NONE      = 0u,
  STEALIFY_CQ_FLAG_CANCELLED = (1u << 0),
  STEALIFY_CQ_FLAG_OVERFLOW  = (1u << 1),
  STEALIFY_CQ_FLAG_CHAIN_ERR = (1u << 2)
};

/* -------------------------------------------------------------------------- */
/* Ring structures (natural alignment, zero implicit padding)                 */
/* -------------------------------------------------------------------------- */

/**
 * Shared ring control header (64 bytes, 1 cache line).
 * Placed at byte offset 0 of the SharedArrayBuffer backing the ring.
 */
typedef struct StealifyRingHeader {
  uint32_t abi_magic;       /* Must equal STEALIFY_B8G_ABI_MAGIC_V1. */
  uint32_t abi_version;     /* Must equal STEALIFY_B8G_ABI_VERSION_V1. */
  uint32_t ring_capacity;   /* Power-of-two slot count for SQ and CQ. */
  uint32_t ring_mask;       /* ring_capacity - 1. */
  uint32_t sq_head;         /* Consumer index into SQ (atomic in shared memory). */
  uint32_t sq_tail;         /* Producer index into SQ (atomic in shared memory). */
  uint32_t cq_head;         /* Consumer index into CQ (atomic in shared memory). */
  uint32_t cq_tail;         /* Producer index into CQ (atomic in shared memory). */
  uint32_t capability_mask; /* Bitwise OR of allowed CAP_* flags. */
  uint32_t flags;           /* Reserved header state flags. */
  uint32_t dropped_cq;      /* Count of completions dropped due to full CQ. */
  uint32_t commit_mode;     /* StealifyCommitMode value. */
  uint64_t epoch;           /* Monotonic ring epoch / generation counter. */
  uint64_t reserved;        /* Must be zero. */
} StealifyRingHeader;

/**
 * Submission queue entry (64 bytes, 1 cache line).
 */
typedef struct StealifySqEntry {
  uint16_t opcode;         /* StealifySqOpcode value. */
  uint16_t flags;          /* Bitwise OR of StealifySqFlags. */
  uint32_t capability;     /* Single required CAP_* bit for this op. */
  uint32_t chain_id;       /* 0 = unchained out-of-order, >0 = ordered chain. */
  uint32_t seq_in_chain;   /* Monotonic sequence number within chain_id. */
  int32_t  fd_or_handle;   /* OS descriptor/handle, or -1 if unused. */
  uint32_t length;         /* Transfer length in bytes, if applicable. */
  uint64_t user_data;      /* Caller-supplied correlation token. */
  uint64_t addr_or_offset; /* Arena byte offset or virtual buffer address. */
  uint64_t deadline_ns;    /* Target deadline in nanoseconds (for timers). */
  uint64_t arg0;           /* Opcode-specific parameter 0. */
  uint64_t arg1;           /* Opcode-specific parameter 1. */
} StealifySqEntry;

/**
 * Completion queue entry (32 bytes).
 */
typedef struct StealifyCqEntry {
  uint64_t user_data;       /* Echoed from StealifySqEntry.user_data. */
  int32_t  result;          /* >= 0 success / byte count, < 0 negative errno. */
  uint32_t flags;           /* Bitwise OR of StealifyCqFlags. */
  uint32_t chain_id;        /* Echoed from StealifySqEntry.chain_id. */
  uint32_t seq_in_chain;    /* Echoed from StealifySqEntry.seq_in_chain. */
  uint64_t completed_at_ns; /* Completion timestamp in nanoseconds. */
} StealifyCqEntry;

/* -------------------------------------------------------------------------- */
/* Compile-time ABI layout verification                                       */
/* -------------------------------------------------------------------------- */

#if defined(__STDC_VERSION__) && (__STDC_VERSION__ >= 201112L)
_Static_assert(sizeof(StealifyRingHeader) == 64, "StealifyRingHeader must be 64 bytes");
_Static_assert(sizeof(StealifySqEntry) == 64, "StealifySqEntry must be 64 bytes");
_Static_assert(sizeof(StealifyCqEntry) == 32, "StealifyCqEntry must be 32 bytes");
_Static_assert(offsetof(StealifyRingHeader, epoch) == 48, "StealifyRingHeader.epoch must be at offset 48");
_Static_assert(offsetof(StealifySqEntry, user_data) == 24, "StealifySqEntry.user_data must be at offset 24");
_Static_assert(offsetof(StealifyCqEntry, completed_at_ns) == 24, "StealifyCqEntry.completed_at_ns must be at offset 24");
#endif

#ifdef __cplusplus
} /* extern "C" */
#endif

#endif /* STEALIFY_B8G_ABI_H */
