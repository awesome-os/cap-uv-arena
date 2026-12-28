import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertPolicyAdmission,
  evaluatePolicyAdmission,
  type PolicyConfig,
  type PolicyRequest,
} from '../src/index.mts';

const BASE_POLICY: PolicyConfig = {
  allowedCaps: ['arena', 'clock', 'fs.read'],
  denyList: ['net.raw'],
  requireDeterministicSeed: true,
  envelope: {
    tempC: { min: 0, max: 70 },
    voltage12v: { min: 11.2, max: 12.8 },
  },
};

const BASE_REQUEST: PolicyRequest = {
  requiredCaps: ['arena', 'clock'],
  grantedCaps: ['arena', 'clock', 'fs.read'],
  seed: 42,
  metrics: { tempC: 35, voltage12v: 12.0 },
};

test('allows valid request and assertPolicyAdmission does not throw', () => {
  const decision = evaluatePolicyAdmission(BASE_REQUEST, BASE_POLICY);
  assert.deepEqual(decision, {
    allowed: true,
    ruleId: 'allow',
    reason: 'All policy admission checks passed.',
  });
  assert.doesNotThrow(() => assertPolicyAdmission(BASE_REQUEST, BASE_POLICY));
});

test('denies revoked requests with trust-revoked', () => {
  const decision = evaluatePolicyAdmission({ ...BASE_REQUEST, revoked: true }, BASE_POLICY);
  assert.equal(decision.allowed, false);
  assert.equal(decision.ruleId, 'trust-revoked');
  assert.throws(
    () => assertPolicyAdmission({ ...BASE_REQUEST, revoked: true }, BASE_POLICY),
    /trust-revoked/,
  );
});

test('denies denyList and unallowed capabilities with policy-denied', () => {
  const denied = evaluatePolicyAdmission(
    { ...BASE_REQUEST, requiredCaps: ['net.raw'], grantedCaps: ['net.raw'] },
    BASE_POLICY,
  );
  assert.equal(denied.allowed, false);
  assert.equal(denied.ruleId, 'policy-denied');

  const notAllowed = evaluatePolicyAdmission(
    { ...BASE_REQUEST, requiredCaps: ['gpu.debug'], grantedCaps: ['gpu.debug'] },
    BASE_POLICY,
  );
  assert.equal(notAllowed.allowed, false);
  assert.equal(notAllowed.ruleId, 'policy-denied');
});

test('denies ungranted required capabilities with cap-missing', () => {
  const decision = evaluatePolicyAdmission(
    { ...BASE_REQUEST, requiredCaps: ['arena', 'fs.read'], grantedCaps: ['arena'] },
    BASE_POLICY,
  );
  assert.equal(decision.allowed, false);
  assert.equal(decision.ruleId, 'cap-missing');
});

test('enforces deterministic seed when required by policy or request', () => {
  for (const badSeed of [undefined, '', Number.NaN, Number.POSITIVE_INFINITY]) {
    const decision = evaluatePolicyAdmission(
      { ...BASE_REQUEST, seed: badSeed },
      BASE_POLICY,
    );
    assert.equal(decision.allowed, false);
    assert.equal(decision.ruleId, 'seed-required');
  }

  const reqOnly = evaluatePolicyAdmission(
    { requiredCaps: ['clock'], grantedCaps: ['clock'], deterministicRequired: true },
    { allowedCaps: ['clock'] },
  );
  assert.equal(reqOnly.allowed, false);
  assert.equal(reqOnly.ruleId, 'seed-required');

  const stringSeed = evaluatePolicyAdmission(
    { ...BASE_REQUEST, seed: 'det-seed-001' },
    BASE_POLICY,
  );
  assert.equal(stringSeed.allowed, true);

  const bigintSeed = evaluatePolicyAdmission(
    { ...BASE_REQUEST, seed: 99n },
    BASE_POLICY,
  );
  assert.equal(bigintSeed.allowed, true);
});

test('enforces numeric envelope min/max and finiteness with envelope-exceeded', () => {
  const overMax = evaluatePolicyAdmission(
    { ...BASE_REQUEST, metrics: { tempC: 75, voltage12v: 12.0 } },
    BASE_POLICY,
  );
  assert.equal(overMax.allowed, false);
  assert.equal(overMax.ruleId, 'envelope-exceeded');

  const underMin = evaluatePolicyAdmission(
    { ...BASE_REQUEST, metrics: { tempC: 35, voltage12v: 10.5 } },
    BASE_POLICY,
  );
  assert.equal(underMin.allowed, false);
  assert.equal(underMin.ruleId, 'envelope-exceeded');

  const nanMetric = evaluatePolicyAdmission(
    { ...BASE_REQUEST, metrics: { tempC: Number.NaN } },
    BASE_POLICY,
  );
  assert.equal(nanMetric.allowed, false);
  assert.equal(nanMetric.ruleId, 'envelope-exceeded');
});

test('produces identical deterministic output regardless of cap ordering', () => {
  const a = evaluatePolicyAdmission(
    { requiredCaps: ['fs.read', 'clock'], grantedCaps: [] },
    { allowedCaps: ['clock', 'fs.read'] },
  );
  const b = evaluatePolicyAdmission(
    { requiredCaps: ['clock', 'fs.read'], grantedCaps: [] },
    { allowedCaps: ['fs.read', 'clock'] },
  );
  assert.deepEqual(a, b);
});
