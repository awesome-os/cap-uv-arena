/**
 * @file src/policy-filter.mts
 * @description Unified Runtime Policy Filter — canonical, zero-dependency,
 * zero-`node:*`, `erasableSyntaxOnly: true` admission/capability/safety-rail
 * predicate shared across native, Node, and browser/Worker hosts.
 *
 * Pure, deterministic, side-effect-free: identical inputs always produce
 * identical outputs regardless of host environment or wall-clock time.
 */

export type PolicyRuleId =
  | 'allow'
  | 'cap-missing'
  | 'trust-revoked'
  | 'envelope-exceeded'
  | 'seed-required'
  | 'policy-denied';

export interface PolicyMetricBounds {
  readonly min?: number;
  readonly max?: number;
}

export interface PolicyEnvelope {
  readonly [metricKey: string]: PolicyMetricBounds | undefined;
}

export interface PolicyRequest {
  readonly requiredCaps: readonly string[];
  readonly grantedCaps: readonly string[];
  readonly revoked?: boolean;
  readonly deterministicRequired?: boolean;
  readonly seed?: number | string | bigint | undefined;
  readonly metrics?: Readonly<Record<string, number | undefined>>;
}

export interface PolicyConfig {
  readonly allowedCaps: readonly string[];
  readonly denyList?: readonly string[];
  readonly requireDeterministicSeed?: boolean;
  readonly envelope?: PolicyEnvelope;
}

export interface PolicyDecision {
  readonly allowed: boolean;
  readonly ruleId: PolicyRuleId;
  readonly reason: string;
}

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

function hasValidSeed(seed: PolicyRequest['seed']): boolean {
  if (seed === undefined || seed === '') {
    return false;
  }
  if (typeof seed === 'number' && !Number.isFinite(seed)) {
    return false;
  }
  return true;
}

function deny(ruleId: Exclude<PolicyRuleId, 'allow'>, reason: string): PolicyDecision {
  return { allowed: false, ruleId, reason };
}

/**
 * Evaluates a runtime admission request against a policy configuration.
 *
 * Check order (deterministic across hosts and input ordering):
 * 1. `trust-revoked` — explicit trust revocation.
 * 2. `policy-denied` — required capability in `denyList` or absent from `allowedCaps`.
 * 3. `cap-missing` — required capability not present in `grantedCaps`.
 * 4. `seed-required` — deterministic execution requested/required without a valid seed.
 * 5. `envelope-exceeded` — numeric metric missing finiteness or outside `{ min, max }` bounds.
 * 6. `allow` — all checks passed.
 */
export function evaluatePolicyAdmission(
  request: PolicyRequest,
  policy: PolicyConfig,
): PolicyDecision {
  if (request.revoked === true) {
    return deny('trust-revoked', 'Request identity or artifact trust has been revoked.');
  }

  const required = sortedUnique(request.requiredCaps);
  const granted = new Set(request.grantedCaps);
  const allowed = new Set(policy.allowedCaps);
  const denied = new Set(policy.denyList ?? []);

  for (const cap of required) {
    if (denied.has(cap)) {
      return deny('policy-denied', `Capability '${cap}' is explicitly denied by policy.`);
    }
    if (!allowed.has(cap)) {
      return deny('policy-denied', `Capability '${cap}' is not permitted by policy.`);
    }
  }

  for (const cap of required) {
    if (!granted.has(cap)) {
      return deny('cap-missing', `Required capability '${cap}' has not been granted.`);
    }
  }

  const seedRequired =
    policy.requireDeterministicSeed === true || request.deterministicRequired === true;
  if (seedRequired && !hasValidSeed(request.seed)) {
    return deny(
      'seed-required',
      'Deterministic execution requires a finite numeric, non-empty string, or bigint seed.',
    );
  }

  if (policy.envelope !== undefined && request.metrics !== undefined) {
    const metricKeys = Object.keys(policy.envelope).sort();
    for (const key of metricKeys) {
      const bounds = policy.envelope[key];
      const value = request.metrics[key];
      if (bounds === undefined || value === undefined) {
        continue;
      }
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        return deny(
          'envelope-exceeded',
          `Metric '${key}' must be a finite number (got ${String(value)}).`,
        );
      }
      if (bounds.min !== undefined && value < bounds.min) {
        return deny(
          'envelope-exceeded',
          `Metric '${key}'=${value} is below minimum bound ${bounds.min}.`,
        );
      }
      if (bounds.max !== undefined && value > bounds.max) {
        return deny(
          'envelope-exceeded',
          `Metric '${key}'=${value} exceeds maximum bound ${bounds.max}.`,
        );
      }
    }
  }

  return {
    allowed: true,
    ruleId: 'allow',
    reason: 'All policy admission checks passed.',
  };
}

/**
 * Throws a descriptive `Error` if `evaluatePolicyAdmission(request, policy)` denies admission.
 */
export function assertPolicyAdmission(
  request: PolicyRequest,
  policy: PolicyConfig,
): void {
  const decision = evaluatePolicyAdmission(request, policy);
  if (!decision.allowed) {
    throw new Error(`Policy admission denied [${decision.ruleId}]: ${decision.reason}`);
  }
}
