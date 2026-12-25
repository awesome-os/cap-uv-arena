/**
 * @file src/native/stealify_b8g_node.c
 * @brief Minimal Node-API binding wrapper for `stealify-b8g.node` matching
 *        `StealifyNativeAddon` in `src/addon-binding.mts`.
 *
 * Exposes:
 *   - `abiMagic`: number (0x31473842)
 *   - `submit(op)`: bigint sequence number
 *   - `drain()`: Array<CqEntry>
 *   - `close()`: void
 *
 * Build with `-DSTEALIFY_BUILD_NAPI` and Node-API headers (`<node_api.h>`) to
 * produce a `.node` shared library. Without `STEALIFY_BUILD_NAPI`, compiles
 * cleanly as a pure C11 headerless stub reporting the ABI magic and backend name.
 */

#include "../stealify_b8g_abi.h"
#include "stealify_b8g_ring.h"

#ifdef STEALIFY_BUILD_NAPI

#include <node_api.h>
#include <string.h>

#define NODE_RING_CAPACITY 256u

typedef struct StealifyNodeState {
  StealifyRingHeader header;
  StealifySqEntry    sq[NODE_RING_CAPACITY];
  StealifyCqEntry    cq[NODE_RING_CAPACITY];
  StealifyRing       ring;
  int                initialized;
} StealifyNodeState;

static StealifyNodeState g_state;

static void ensure_initialized(void) {
  if (!g_state.initialized) {
    stealify_ring_init(
        &g_state.ring,
        &g_state.header,
        g_state.sq,
        g_state.cq,
        NODE_RING_CAPACITY,
        STEALIFY_CAP_ALL_MASK,
        STEALIFY_COMMIT_PER_OP);
    g_state.initialized = 1;
  }
}

static uint32_t get_u32_prop(napi_env env, napi_value obj, const char* name, uint32_t fallback) {
  bool has = false;
  if (napi_has_named_property(env, obj, name, &has) != napi_ok || !has) {
    return fallback;
  }
  napi_value val;
  if (napi_get_named_property(env, obj, name, &val) != napi_ok) {
    return fallback;
  }
  uint32_t out = fallback;
  if (napi_get_value_uint32(env, val, &out) != napi_ok) {
    return fallback;
  }
  return out;
}

static uint64_t get_u64_bigint_prop(napi_env env, napi_value obj, const char* name, uint64_t fallback) {
  bool has = false;
  if (napi_has_named_property(env, obj, name, &has) != napi_ok || !has) {
    return fallback;
  }
  napi_value val;
  if (napi_get_named_property(env, obj, name, &val) != napi_ok) {
    return fallback;
  }
  uint64_t out = fallback;
  bool lossless = true;
  if (napi_get_value_bigint_uint64(env, val, &out, &lossless) != napi_ok) {
    return fallback;
  }
  return out;
}

static napi_value napi_submit(napi_env env, napi_callback_info info) {
  ensure_initialized();

  size_t argc = 1;
  napi_value argv[1];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
    napi_throw_type_error(env, NULL, "submit(op) requires an op object");
    return NULL;
  }

  StealifySqEntry sqe;
  memset(&sqe, 0, sizeof(sqe));
  sqe.opcode = (uint16_t)get_u32_prop(env, argv[0], "op", STEALIFY_OP_NOP);
  sqe.flags = (uint16_t)get_u32_prop(env, argv[0], "flags", STEALIFY_SQ_FLAG_NONE);
  sqe.capability = get_u32_prop(env, argv[0], "capability", CAP_ARENA);
  sqe.arg0 = (uint64_t)get_u32_prop(env, argv[0], "arg0", 0u);
  sqe.user_data = get_u64_bigint_prop(env, argv[0], "userData", 0u);

  uint32_t seq = 0u;
  int rc = stealify_ring_submit(&g_state.ring, &sqe, &seq);
  if (rc != 0) {
    napi_throw_error(env, NULL, "stealify ring submission queue full");
    return NULL;
  }

  napi_value result;
  napi_create_bigint_uint64(env, (uint64_t)seq, &result);
  return result;
}

static napi_value napi_drain(napi_env env, napi_callback_info info) {
  (void)info;
  ensure_initialized();

  stealify_ring_process_sq(&g_state.ring, 0u);

  StealifyCqEntry entries[NODE_RING_CAPACITY];
  uint32_t count = stealify_ring_drain(&g_state.ring, entries, NODE_RING_CAPACITY);

  napi_value arr;
  napi_create_array_with_length(env, count, &arr);

  for (uint32_t i = 0; i < count; ++i) {
    napi_value obj;
    napi_create_object(env, &obj);

    napi_value v_ud, v_res, v_flags, v_chain, v_seq, v_ts;
    napi_create_bigint_uint64(env, entries[i].user_data, &v_ud);
    napi_create_int32(env, entries[i].result, &v_res);
    napi_create_uint32(env, entries[i].flags, &v_flags);
    napi_create_uint32(env, entries[i].chain_id, &v_chain);
    napi_create_uint32(env, entries[i].seq_in_chain, &v_seq);
    napi_create_bigint_uint64(env, entries[i].completed_at_ns, &v_ts);

    napi_set_named_property(env, obj, "userData", v_ud);
    napi_set_named_property(env, obj, "result", v_res);
    napi_set_named_property(env, obj, "flags", v_flags);
    napi_set_named_property(env, obj, "chainId", v_chain);
    napi_set_named_property(env, obj, "seqInChain", v_seq);
    napi_set_named_property(env, obj, "completedAtNs", v_ts);

    napi_set_element(env, arr, i, obj);
  }

  return arr;
}

static napi_value napi_close(napi_env env, napi_callback_info info) {
  (void)info;
  if (g_state.initialized) {
    stealify_ring_close(&g_state.ring);
    g_state.initialized = 0;
  }
  napi_value undef;
  napi_get_undefined(env, &undef);
  return undef;
}

static napi_value init_addon(napi_env env, napi_value exports) {
  napi_value magic;
  napi_create_uint32(env, STEALIFY_B8G_ABI_MAGIC_V1, &magic);
  napi_set_named_property(env, exports, "abiMagic", magic);

  napi_property_descriptor descs[] = {
    { "submit", NULL, napi_submit, NULL, NULL, NULL, napi_default, NULL },
    { "drain",  NULL, napi_drain,  NULL, NULL, NULL, napi_default, NULL },
    { "close",  NULL, napi_close,  NULL, NULL, NULL, napi_default, NULL },
  };
  napi_define_properties(env, exports, sizeof(descs) / sizeof(descs[0]), descs);
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, init_addon)

#else /* !STEALIFY_BUILD_NAPI */

/* Headerless standalone compile guard: verifies ABI compatibility without Node headers. */
uint32_t stealify_b8g_node_abi_magic(void) {
  return STEALIFY_B8G_ABI_MAGIC_V1;
}

const char* stealify_b8g_node_backend_name(void) {
  return stealify_ring_backend_name();
}

#endif /* STEALIFY_BUILD_NAPI */
