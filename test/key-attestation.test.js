const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const sample = require('./fixtures/key-attestation-tee.json');
const grapheneos = require('./fixtures/key-attestation-grapheneos.json');
const { verifyKeyAttestation } = require('../services/profile-ms/key-attestation');
const { startProfileMs, signupWithUsername, bearer } = require('./helpers/profile-ms');

const expect = {
  challenge: Buffer.from(sample.challenge),
  packageName: sample.packageName,
  certDigests: [sample.certDigest]
};
const rejects = (chain, overrides, reason) =>
  assert.throws(() => verifyKeyAttestation(chain, { ...expect, ...overrides }), { message: reason });

describe('verifyKeyAttestation (decision 278)', () => {
  test('a real TEE chain verifies and says what it is', () => {
    const attested = verifyKeyAttestation(sample.chain, expect);
    assert.equal(attested.securityLevel, 'TrustedEnvironment');
    assert.equal(attested.bootState, 'Unverified');
    assert.equal(attested.deviceLocked, false);
  });

  test('GrapheneOS passes: its phones attest with the same Google-rooted hardware keys', () => {
    // Pixel 9, StrongBox, Remote Key Provisioning chain; locked with GrapheneOS's own boot key
    const attested = verifyKeyAttestation(grapheneos.chain, {
      challenge: Buffer.from(grapheneos.challenge, 'base64'),
      packageName: grapheneos.packageName,
      certDigests: [grapheneos.certDigest]
    });
    assert.equal(attested.securityLevel, 'StrongBox');
    assert.equal(attested.bootState, 'SelfSigned');
    assert.equal(attested.deviceLocked, true);
  });

  test('another challenge, package or signing certificate is refused', () => {
    rejects(sample.chain, { challenge: Buffer.from('abd') }, 'wrong challenge');
    rejects(sample.chain, { packageName: 'com.one9x.vartalap' }, 'wrong package');
    rejects(sample.chain, { certDigests: ['00'.repeat(32)] }, 'wrong signing certificate');
  });

  test('a revoked certificate anywhere in the chain is refused', () => {
    const serial = new crypto.X509Certificate(Buffer.from(sample.chain[1], 'base64')).serialNumber;
    rejects(sample.chain, { revoked: new Set([serial.toLowerCase().replace(/^0+/, '')]) }, 'revoked');
  });

  test('a chain that is not signed link by link up to a Google root is refused', () => {
    rejects(sample.chain.slice(0, 3), {}, 'not a Google root');
    rejects([sample.chain[0], ...sample.chain.slice(2)], {}, 'broken chain');
    rejects([sample.chain[0]], {}, 'bad chain length');
    rejects(['bm90IGEgY2VydA==', sample.chain[3]], {}, 'bad certificate');
  });
});

describe('/auth/otp with --otp-attestation=on (decision 278)', () => {
  /** @type {Awaited<ReturnType<typeof startProfileMs>>} */
  let app;

  before(async () => {
    app = await startProfileMs('profile_ms_test_attestation', {
      flags: [
        '--otp-attestation=on',
        '--otp-rate-unattested-hour=1',
        `--attestation-package=${sample.packageName}`,
        `--attestation-cert-digests=${sample.certDigest}`
      ]
    });
    // no network in a test: nothing is revoked
    app.server.revocations = { get: async () => new Set() };
  });

  after(async () => {
    await app.stop();
  });

  const post = (url, payload) => app.inject({ method: 'POST', url, payload });

  test('the challenge is 32 random bytes, base64url', async () => {
    const res = await post('/auth/otp/challenge', {});
    assert.equal(res.statusCode, 200);
    const { challenge, expiresInSec } = JSON.parse(res.payload);
    assert.equal(Buffer.from(challenge, 'base64url').length, 32);
    assert.equal(expiresInSec, 600);
  });

  test('unattested sends share one budget; an attested one spends none of it, once', async () => {
    // the sample is attested over "abc", which no /otp/challenge issued: its
    // first use counts as that issue, so it is unattested, the second attested
    const attestation = { challenge: Buffer.from(sample.challenge).toString('base64url'), chain: sample.chain };
    const send = (phone) => post('/auth/otp/send', { phone, deviceId: 'd1', attestation });

    assert.equal((await send('+919000001001')).statusCode, 200, 'unattested, spends the budget of 1');
    assert.equal((await send('+919000001002')).statusCode, 200, 'attested, the budget is not asked');
    const replay = await send('+919000001003');
    assert.equal(replay.statusCode, 429, 'a replay is unattested, and the budget is spent');
    const { error } = JSON.parse(replay.payload);
    assert.equal(error.code, 'OTP_RATE_LIMITED');
    assert.equal(error.scope, 'unattested');

    const none = await post('/auth/otp/send', { phone: '+919000001004', deviceId: 'd1' });
    assert.equal(none.statusCode, 429, 'so is a send without one');
  });
});

describe('a signed-in phone attests without signing in again (decision 296)', () => {
  /** @type {Awaited<ReturnType<typeof startProfileMs>>} */
  let app;
  let user;

  before(async () => {
    app = await startProfileMs('profile_ms_test_attest_device', {
      flags: [
        '--otp-attestation=on',
        `--attestation-package=${sample.packageName}`,
        `--attestation-cert-digests=${sample.certDigest}`
      ]
    });
    app.server.revocations = { get: async () => new Set() };
    user = await signupWithUsername(app, { phone: '+919000002001', username: 'att_device' });
  });

  after(async () => {
    await app.stop();
  });

  /** What the session row holds, on either database. */
  const recorded = async () => {
    if (process.env.TEST_DB === 'pg') {
      const { rows } = await app.raw.query('SELECT attestation FROM sessions WHERE user_id = $1', [user.user_id]);
      return rows[0].attestation;
    }
    return (await app.raw.collection('sessions').findOne({ user_id: user.user_id })).attestation;
  };

  test('it is checked like a sign-in\'s, recorded on the session, once per challenge', async () => {
    const attest = (headers) => app.inject({
      method: 'POST',
      url: '/users/me/attestation',
      headers,
      payload: { challenge: Buffer.from(sample.challenge).toString('base64url'), chain: sample.chain }
    });
    assert.equal((await attest({})).statusCode, 401, 'signed in only');
    // "abc" was never issued: its first use counts as the issue
    const first = await attest(bearer(user.accesskey));
    assert.equal(first.statusCode, 422);
    assert.equal(JSON.parse(first.payload).error.code, 'ATTESTATION_INVALID');
    assert.equal((await recorded()) ?? null, null, 'nothing recorded yet');
    assert.equal((await attest(bearer(user.accesskey))).statusCode, 204);
    const saved = await recorded();
    assert.equal(saved.securityLevel, 'TrustedEnvironment');
    assert.equal(saved.bootState, 'Unverified');
    assert.ok(saved.at, 'when');
    assert.equal((await attest(bearer(user.accesskey))).statusCode, 422, 'a challenge is used once');
  });
});
