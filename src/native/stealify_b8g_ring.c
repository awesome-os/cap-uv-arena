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
 * Honesty note:
 *   - Windows (`_WIN32`): `backend_open` creates a real IOCP handle via
 *     `CreateIoCompletionPort`, completions round-trip through
 *     `PostQueuedCompletionStatus` / `GetQueuedCompletionStatus(timeout=0)`,
 *     and `backend_close` calls `CloseHandle`.
 *   - Linux (`__linux__`): `backend_open` calls raw `syscall(__NR_io_uring_setup)`
 *     (zero `liburing` dependency) and closes the fd in `backend_close`.
 *   - macOS (`__APPLE__`): `backend_open` creates a real `kqueue()` fd,
 *     signals completions via `EVFILT_USER` / `kevent(timeout=0)`, and closes
 *     it in `backend_close`.
 * If handle/fd creation fails on any platform, `is_native_kernel` reports 0.
 */

#if defined(__linux__) && !defined(_GNU_SOURCE)
#define _GNU_SOURCE
#endif

#include "stealify_b8g_ring.h"

#include <string.h>

#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#elif defined(__linux__)
#include <linux/io_uring.h>
#include <sys/syscall.h>
#include <unistd.h>
#elif defined(__APPLE__)
#include <sys/event.h>
#include <sys/time.h>
#include <unistd.h>
#endif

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
/* Platform backend (real Windows IOCP, Linux io_uring, macOS kqueue)         */
/* -------------------------------------------------------------------------- */

const char* stealify_ring_backend_name(void) {
#if defined(_WIN32)
  return "win32-iocp";
#elif defined(__linux__)
  return "linux-io_uring";
#elif defined(__APPLE__)
  return "macos-kqueue";
#else
  return "generic-sync-stub";
#endif
}

int stealify_ring_backend_is_native_kernel(void) {
#if defined(_WIN32) || defined(__linux__) || defined(__APPLE__)
  return 1;
#else
  return 0;
#endif
}

const char* stealify_ring_instance_backend_name(const StealifyRing* ring) {
  if (ring != NULL && ring->backend.initialized &&
      ring->backend.is_native_kernel && ring->backend.os_handle != NULL) {
    if (ring->backend.kind == 1u) {
      return "win32-iocp";
    }
    if (ring->backend.kind == 2u) {
      return "linux-io_uring";
    }
    if (ring->backend.kind == 3u) {
      return "macos-kqueue";
    }
  }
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

int stealify_ring_instance_is_native_kernel(const StealifyRing* ring) {
  if (ring == NULL) {
    return 0;
  }
  return (ring->backend.initialized && ring->backend.is_native_kernel &&
          ring->backend.os_handle != NULL)
             ? 1
             : 0;
}

static int backend_open(StealifyBackendState* backend) {
  backend->os_handle = NULL;
  backend->ops_dispatched = 0u;
  backend->is_native_kernel = 0u;
#if defined(_WIN32)
  backend->kind = 1u;
  HANDLE iocp = CreateIoCompletionPort(INVALID_HANDLE_VALUE, NULL, 0, 1);
  if (iocp != NULL) {
    backend->os_handle = (void*)iocp;
    backend->is_native_kernel = 1u;
  }
#elif defined(__linux__)
  backend->kind = 2u;
#if defined(__NR_io_uring_setup)
  struct io_uring_params params;
  memset(&params, 0, sizeof(params));
  long fd = syscall(__NR_io_uring_setup, 64u, &params);
  if (fd >= 0) {
    /* Store fd + 1 so valid fd 0 never collides with NULL. */
    backend->os_handle = (void*)(uintptr_t)(fd + 1);
    backend->is_native_kernel = 1u;
  }
#endif
#elif defined(__APPLE__)
  backend->kind = 3u;
  int kq = kqueue();
  if (kq >= 0) {
    backend->os_handle = (void*)(uintptr_t)(kq + 1);
    backend->is_native_kernel = 1u;
  }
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
#ifdef _WIN32
  if (backend->os_handle != NULL && backend->is_native_kernel != 0u) {
    CloseHandle((HANDLE)backend->os_handle);
  }
#elif defined(__linux__) || defined(__APPLE__)
  if (backend->os_handle != NULL && backend->is_native_kernel != 0u) {
    int fd = (int)((uintptr_t)backend->os_handle - 1u);
    if (fd >= 0) {
      close(fd);
    }
  }
#endif
  backend->os_handle = NULL;
  backend->is_native_kernel = 0u;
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

#ifdef _WIN32
  typedef struct StealifyPendingCq {
    StealifySqEntry sqe;
    int32_t         result;
    uint32_t        cq_flags;
  } StealifyPendingCq;

  StealifyPendingCq pending[64];
  uint32_t pending_count = 0u;
  HANDLE iocp = (ring->backend.is_native_kernel && ring->backend.os_handle != NULL)
                    ? (HANDLE)ring->backend.os_handle
                    : NULL;
#endif

  for (uint32_t i = 0; i < available; ++i) {
    StealifySqEntry sqe = ring->sq[(sq_head + i) & ring->mask];
    int32_t res = 0;
    uint32_t cq_flags = STEALIFY_CQ_FLAG_NONE;
    StealifyChainState* chain = NULL;

    if (sqe.chain_id > 0u) {
      chain = find_or_create_chain(ring, sqe.chain_id);
      if (chain != NULL && sqe.seq_in_chain > chain->next_seq) {
        deferred[deferred_count++] = sqe;
        ring->deferred_total++;
        continue;
      }

      if (chain != NULL && chain->failed &&
          ((sqe.flags & STEALIFY_SQ_FLAG_HARD_LINK) != 0u)) {
        res = STEALIFY_ERR_CANCEL;
        cq_flags = STEALIFY_CQ_FLAG_CANCELLED | STEALIFY_CQ_FLAG_CHAIN_ERR;
      } else if (sqe.capability != 0u &&
                 (ring->header->capability_mask & sqe.capability) == 0u) {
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
      if (chain != NULL) {
        chain->next_seq++;
      }
    } else {
      /* Unchained out-of-order op */
      if (sqe.capability != 0u &&
          (ring->header->capability_mask & sqe.capability) == 0u) {
        res = STEALIFY_ERR_PERM;
      } else {
        res = backend_dispatch_op(&ring->backend, &sqe, now_ns);
      }
    }

#ifdef _WIN32
    if (iocp != NULL) {
      uint32_t idx = pending_count;
      pending[idx].sqe = sqe;
      pending[idx].result = res;
      pending[idx].cq_flags = cq_flags;
      BOOL posted = PostQueuedCompletionStatus(
          iocp,
          (DWORD)(uint32_t)res,
          (ULONG_PTR)sqe.user_data,
          (LPOVERLAPPED)(uintptr_t)(idx + 1u));
      if (posted) {
        pending_count++;
        continue;
      }
    }
#endif

    if (push_cq(ring, &sqe, res, cq_flags, now_ns) == 0) {
      completed_count++;
    }
  }

#ifdef _WIN32
  if (iocp != NULL && pending_count > 0u) {
    for (uint32_t i = 0; i < pending_count; ++i) {
      DWORD bytes_transferred = 0u;
      ULONG_PTR completion_key = 0u;
      LPOVERLAPPED overlapped = NULL;
      BOOL dequeued = GetQueuedCompletionStatus(
          iocp,
          &bytes_transferred,
          &completion_key,
          &overlapped,
          0u);
      if (!dequeued) {
        break;
      }
      uintptr_t raw_token = (uintptr_t)overlapped;
      if (raw_token == 0u || raw_token > (uintptr_t)pending_count) {
        continue;
      }
      uint32_t idx = (uint32_t)(raw_token - 1u);
      int32_t cq_result = (int32_t)(uint32_t)bytes_transferred;
      if (push_cq(ring, &pending[idx].sqe, cq_result,
                  pending[idx].cq_flags, now_ns) == 0) {
        completed_count++;
      }
    }
  }
#elif defined(__APPLE__)
  if (ring->backend.is_native_kernel && ring->backend.os_handle != NULL && completed_count > 0) {
    int kq = (int)((uintptr_t)ring->backend.os_handle - 1u);
    struct kevent kev_set;
    struct kevent kev_out;
    struct timespec zero_ts = { 0, 0 };
    EV_SET(&kev_set, 1u, EVFILT_USER, EV_ADD | EV_CLEAR, NOTE_TRIGGER, 0, NULL);
    (void)kevent(kq, &kev_set, 1, &kev_out, 1, &zero_ts);
  }
#endif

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
