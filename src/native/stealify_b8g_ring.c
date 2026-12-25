/**
 * @file src/native/stealify_b8g_ring.c
 * @brief Clean C11 ring proactor implementation backed by `stealify_b8g_abi.h`.
 *
 * Implements:
 *   - Power-of-two ring initialization (64B header / 64B SQ / 32B CQ)
 *   - Atomic-friendly acquire/release SQ/CQ index helpers (C11 `<stdatomic.h>`)
 *   - Capability bitmask enforcement per SQ entry
 *   - Per-chain ordering (`chain_id > 0` ordered by `seq_in_chain`, `chain_id == 0` OoO)
 *   - Soft/hard link error propagation (`STEALIFY_SQ_FLAG_HARD_LINK`)
 *   - Platform backend hooks for Windows IOCP, Linux io_uring, and macOS kqueue
 *
 * Honesty note: The platform backend hooks below compile cleanly on each OS
 * target, but real OS kernel queue syscalls (`CreateIoCompletionPort`,
 * `io_uring_setup`, `kqueue`) are NOT yet invoked. All ops currently complete
 * through the synchronous stub hook.
 */

#include "stealify_b8g_ring.h"

#include <string.h>

#if defined(__STDC_VERSION__) && (__STDC_VERSION__ >= 201112L) && !defined(__STDC_NO_ATOMICS__)
#include <stdatomic.h>
#define STEALIFY_HAS_C11_ATOMICS 1
#else
#define STEALIFY_HAS_C11_ATOMICS 0
#endif

/* -------------------------------------------------------------------------- */
/* Atomic-friendly index helpers                                              */
/* -------------------------------------------------------------------------- */

static uint32_t load_u32_acquire(const uint32_t* ptr) {
#if STEALIFY_HAS_C11_ATOMICS
  return atomic_load_explicit((const _Atomic uint32_t*)ptr, memory_order_acquire);
#else
  return *ptr;
#endif
}

static void store_u32_release(uint32_t* ptr, uint32_t value) {
#if STEALIFY_HAS_C11_ATOMICS
  atomic_store_explicit((_Atomic uint32_t*)ptr, value, memory_order_release);
#else
  *ptr = value;
#endif
}

static uint32_t is_power_of_two(uint32_t n) {
  return (n >= 2u) && ((n & (n - 1u)) == 0u);
}

/* -------------------------------------------------------------------------- */
/* Platform backend hooks (OS kernel queue calls are pending stubs)           */
/* -------------------------------------------------------------------------- */

const char* stealify_ring_backend_name(void) {
#if defined(_WIN32)
  return "win32-iocp-stub";
#elif defined(__linux__)
  return "linux-io_uring-stub";
#elif defined(__APPLE__)
  return "macos-kqueue-stub";
#else
  return "generic-sync-stub";
#endif
}

int stealify_ring_backend_is_native_kernel(void) {
  return 0;
}

static int backend_open(StealifyBackendState* backend) {
  backend->os_handle = NULL;
  backend->ops_dispatched = 0u;
#if defined(_WIN32)
  /* Pending: CreateIoCompletionPort(INVALID_HANDLE_VALUE, NULL, 0, 0) */
  backend->kind = 1u;
#elif defined(__linux__)
  /* Pending: syscall(__NR_io_uring_setup, entries, &params) */
  backend->kind = 2u;
#elif defined(__APPLE__)
  /* Pending: kqueue() */
  backend->kind = 3u;
#else
  backend->kind = 0u;
#endif
  backend->initialized = 1u;
  return 0;
}

static int32_t backend_dispatch_op(
    StealifyBackendState*  backend,
    const StealifySqEntry* entry,
    uint64_t               now_ns) {
  (void)now_ns;
  backend->ops_dispatched++;

  switch (entry->opcode) {
    case STEALIFY_OP_NOP:
    case STEALIFY_OP_TIMER:
    case STEALIFY_OP_CLOCK_NOW:
    case STEALIFY_OP_CANCEL:
      return 0;
    case STEALIFY_OP_FS_READ:
    case STEALIFY_OP_FS_WRITE:
    case STEALIFY_OP_NET_RECV:
    case STEALIFY_OP_NET_SEND:
    case STEALIFY_OP_PIPE_READ:
    case STEALIFY_OP_PIPE_WRITE:
      return (int32_t)entry->length;
    case STEALIFY_OP_NET_ACCEPT:
    case STEALIFY_OP_NET_CONNECT:
    case STEALIFY_OP_PROC_SPAWN:
    case STEALIFY_OP_ARENA_ALLOC:
      return 0;
    default:
      return STEALIFY_ERR_INVAL;
  }
}

static void backend_close(StealifyBackendState* backend) {
  /* Pending: CloseHandle / close(ring_fd) / close(kq) */
  backend->os_handle = NULL;
  backend->initialized = 0u;
}

/* -------------------------------------------------------------------------- */
/* Per-chain state tracking                                                   */
/* -------------------------------------------------------------------------- */

static StealifyChainState* find_or_create_chain(StealifyRing* ring, uint32_t chain_id) {
  StealifyChainState* free_slot = NULL;
  for (uint32_t i = 0; i < STEALIFY_MAX_CHAINS; ++i) {
    if (ring->chains[i].active && ring->chains[i].chain_id == chain_id) {
      return &ring->chains[i];
    }
    if (!ring->chains[i].active && free_slot == NULL) {
      free_slot = &ring->chains[i];
    }
  }
  if (free_slot != NULL) {
    free_slot->active = 1u;
    free_slot->chain_id = chain_id;
    free_slot->next_seq = 0u;
    free_slot->failed = 0u;
  }
  return free_slot;
}

/* -------------------------------------------------------------------------- */
/* Public ring proactor functions                                             */
/* -------------------------------------------------------------------------- */

int stealify_ring_init(
    StealifyRing*       ring,
    StealifyRingHeader* header,
    StealifySqEntry*    sq,
    StealifyCqEntry*    cq,
    uint32_t            capacity,
    uint32_t            capability_mask,
    uint32_t            commit_mode) {
  if (ring == NULL || header == NULL || sq == NULL || cq == NULL) {
    return STEALIFY_ERR_INVAL;
  }
  if (!is_power_of_two(capacity)) {
    return STEALIFY_ERR_INVAL;
  }

  memset(ring, 0, sizeof(*ring));
  memset(header, 0, sizeof(*header));
  memset(sq, 0, sizeof(*sq) * capacity);
  memset(cq, 0, sizeof(*cq) * capacity);

  header->abi_magic = STEALIFY_B8G_ABI_MAGIC_V1;
  header->abi_version = STEALIFY_B8G_ABI_VERSION_V1;
  header->ring_capacity = capacity;
  header->ring_mask = capacity - 1u;
  header->sq_head = 0u;
  header->sq_tail = 0u;
  header->cq_head = 0u;
  header->cq_tail = 0u;
  header->capability_mask = capability_mask & STEALIFY_CAP_ALL_MASK;
  header->flags = 0u;
  header->dropped_cq = 0u;
  header->commit_mode = commit_mode;
  header->epoch = 1u;
  header->reserved = 0u;

  ring->header = header;
  ring->sq = sq;
  ring->cq = cq;
  ring->capacity = capacity;
  ring->mask = capacity - 1u;

  return backend_open(&ring->backend);
}

int stealify_ring_submit(
    StealifyRing*          ring,
    const StealifySqEntry* entry,
    uint32_t*              out_seq) {
  if (ring == NULL || ring->header == NULL || entry == NULL) {
    return STEALIFY_ERR_INVAL;
  }

  uint32_t head = load_u32_acquire(&ring->header->sq_head);
  uint32_t tail = load_u32_acquire(&ring->header->sq_tail);

  if ((tail - head) >= ring->capacity) {
    return STEALIFY_ERR_NOSPC;
  }

  uint32_t slot = tail & ring->mask;
  ring->sq[slot] = *entry;

  store_u32_release(&ring->header->sq_tail, tail + 1u);
  ring->submitted_total++;

  if (out_seq != NULL) {
    *out_seq = tail;
  }
  return 0;
}

static int push_cq(
    StealifyRing*          ring,
    const StealifySqEntry* sqe,
    int32_t                result,
    uint32_t               cq_flags,
    uint64_t               now_ns) {
  uint32_t cq_head = load_u32_acquire(&ring->header->cq_head);
  uint32_t cq_tail = load_u32_acquire(&ring->header->cq_tail);

  if ((cq_tail - cq_head) >= ring->capacity) {
    ring->header->dropped_cq++;
    return STEALIFY_ERR_NOSPC;
  }

  StealifyCqEntry cqe;
  cqe.user_data = sqe->user_data;
  cqe.result = result;
  cqe.flags = cq_flags;
  cqe.chain_id = sqe->chain_id;
  cqe.seq_in_chain = sqe->seq_in_chain;
  cqe.completed_at_ns = now_ns;

  ring->cq[cq_tail & ring->mask] = cqe;
  store_u32_release(&ring->header->cq_tail, cq_tail + 1u);
  ring->completed_total++;
  return 0;
}

int stealify_ring_process_sq(StealifyRing* ring, uint64_t now_ns) {
  if (ring == NULL || ring->header == NULL) {
    return STEALIFY_ERR_INVAL;
  }

  uint32_t sq_head = load_u32_acquire(&ring->header->sq_head);
  uint32_t sq_tail = load_u32_acquire(&ring->header->sq_tail);
  uint32_t available = sq_tail - sq_head;
  if (available == 0u) {
    return 0;
  }

  int completed_count = 0;
  uint32_t deferred_count = 0u;
  uint32_t new_tail = sq_head;

  /* Process up to `available` slots in FIFO order, rotating deferred chained ops. */
  StealifySqEntry deferred[64];
  uint32_t max_deferred = (uint32_t)(sizeof(deferred) / sizeof(deferred[0]));
  if (available > max_deferred) {
    available = max_deferred;
  }

  for (uint32_t i = 0; i < available; ++i) {
    StealifySqEntry sqe = ring->sq[(sq_head + i) & ring->mask];

    if (sqe.chain_id > 0u) {
      StealifyChainState* chain = find_or_create_chain(ring, sqe.chain_id);
      if (chain != NULL && sqe.seq_in_chain > chain->next_seq) {
        deferred[deferred_count++] = sqe;
        ring->deferred_total++;
        continue;
      }

      if (chain != NULL && chain->failed &&
          ((sqe.flags & STEALIFY_SQ_FLAG_HARD_LINK) != 0u)) {
        if (push_cq(ring, &sqe, STEALIFY_ERR_CANCEL,
                    STEALIFY_CQ_FLAG_CANCELLED | STEALIFY_CQ_FLAG_CHAIN_ERR,
                    now_ns) == 0) {
          completed_count++;
        }
        chain->next_seq++;
        continue;
      }

      int32_t res = 0;
      uint32_t cq_flags = STEALIFY_CQ_FLAG_NONE;
      if (sqe.capability != 0u && (ring->header->capability_mask & sqe.capability) == 0u) {
        res = STEALIFY_ERR_PERM;
        cq_flags |= STEALIFY_CQ_FLAG_CHAIN_ERR;
        if (chain != NULL) {
          chain->failed = 1u;
        }
      } else {
        res = backend_dispatch_op(&ring->backend, &sqe, now_ns);
        if (res < 0) {
          cq_flags |= STEALIFY_CQ_FLAG_CHAIN_ERR;
          if (chain != NULL) {
            chain->failed = 1u;
          }
        }
      }

      if (push_cq(ring, &sqe, res, cq_flags, now_ns) == 0) {
        completed_count++;
      }
      if (chain != NULL) {
        chain->next_seq++;
      }
      continue;
    }

    /* Unchained out-of-order op */
    int32_t res = 0;
    uint32_t cq_flags = STEALIFY_CQ_FLAG_NONE;
    if (sqe.capability != 0u && (ring->header->capability_mask & sqe.capability) == 0u) {
      res = STEALIFY_ERR_PERM;
    } else {
      res = backend_dispatch_op(&ring->backend, &sqe, now_ns);
    }

    if (push_cq(ring, &sqe, res, cq_flags, now_ns) == 0) {
      completed_count++;
    }
  }

  /* Consume the scanned prefix, then re-queue any deferred chained ops. */
  new_tail = sq_head + available;
  store_u32_release(&ring->header->sq_head, new_tail);

  for (uint32_t i = 0; i < deferred_count; ++i) {
    uint32_t cur_tail = load_u32_acquire(&ring->header->sq_tail);
    ring->sq[cur_tail & ring->mask] = deferred[i];
    store_u32_release(&ring->header->sq_tail, cur_tail + 1u);
  }

  return completed_count;
}

uint32_t stealify_ring_drain(
    StealifyRing*    ring,
    StealifyCqEntry* out_entries,
    uint32_t         max_entries) {
  if (ring == NULL || ring->header == NULL || out_entries == NULL || max_entries == 0u) {
    return 0u;
  }

  uint32_t cq_head = load_u32_acquire(&ring->header->cq_head);
  uint32_t cq_tail = load_u32_acquire(&ring->header->cq_tail);
  uint32_t available = cq_tail - cq_head;
  uint32_t to_drain = available < max_entries ? available : max_entries;

  for (uint32_t i = 0; i < to_drain; ++i) {
    out_entries[i] = ring->cq[(cq_head + i) & ring->mask];
  }

  if (to_drain > 0u) {
    store_u32_release(&ring->header->cq_head, cq_head + to_drain);
  }
  return to_drain;
}

void stealify_ring_close(StealifyRing* ring) {
  if (ring == NULL) {
    return;
  }
  backend_close(&ring->backend);
  if (ring->header != NULL) {
    ring->header->flags = 0u;
  }
}
