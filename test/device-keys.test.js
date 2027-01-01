const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { bundleSchema, publishKeys, claimKeys } = require('../services/profile-ms/device-keys');
const { ProfileMs, parseOptions } = require('../services/profile-ms/profile-ms');
const { AuthError } = require('../services/profile-ms/auth-provider');
const { LocalCache } = require('../libs/cache/local-cache');

const ALICE = '000000001';
const BOB = '000000002';
const publicKey = () => Buffer.concat([Buffer.from([5]), crypto.randomBytes(32)]).toString('base64');
const bundle = (count = 8) => ({
  identityKey: publicKey(), registrationId: 42,
  signedPreKey: { id: 1, publicKey: publicKey(), signature: crypto.randomBytes(64).toString('base64') },
  preKeys: Array.from({ length: count }, (_, id) => ({ id, publicKey: publicKey() }))
});

const quantumPreKey = (id) => ({
  id,
  publicKey: Buffer.concat([Buffer.from([8]), crypto.randomBytes(1568)]).toString('base64'),
  signature: crypto.randomBytes(64).toString('base64')
});

function memoryKeys() {
  const rows = new Map();
  const key = (userId, deviceId) => `${userId}/${deviceId}`;
  return {
    getDeviceKeys: async (userId, deviceId) => structuredClone(rows.get(key(userId, deviceId)) || null),
    saveDeviceKeys: async (record, expected) => {
      const id = key(record.user_id, record.deviceId);
      if ((rows.get(id)?.revision || null) !== expected) return false;
      rows.set(id, structuredClone(record));
      return true;
    },
    listDeviceKeys: async (userId) => structuredClone([...rows.values()].filter((r) => r.user_id === userId)),
    deleteDeviceKeys: async (userId, { deviceId, exceptDeviceId } = {}) => {
      rows.forEach((r, id) => {
        if (r.user_id === userId && (!deviceId || r.deviceId === deviceId)
          && r.deviceId !== exceptDeviceId) rows.delete(id);
      });
    }
  };
}

test('public bundle schema rejects private fields, invalid encodings and duplicate prekey ids', () => {
  const valid = bundle();
  assert.equal(bundleSchema.validate(valid).error, undefined);
  for (const invalid of [ // eslint-disable-line no-restricted-syntax
    { ...valid, privateKey: 'secret' },
    { ...valid, deviceId: 'someone-else' },
    { ...valid, identityKey: Buffer.alloc(33).toString('base64') },
    { ...valid, identityKey: 'not-base64' },
    { ...valid, registrationId: 0 },
    { ...valid, quantumPreKey: { ...quantumPreKey(1), publicKey: publicKey() } },
    { ...valid, signedPreKey: { ...valid.signedPreKey, signature: 'AA==' } },
    { ...valid, preKeys: [valid.preKeys[0], valid.preKeys[0]] },
    { ...valid, preKeys: Array.from({ length: 201 }, (_, id) => ({ id, publicKey: publicKey() })) }
  ]) assert.ok(bundleSchema.validate(invalid).error);
});

test('concurrent claims consume each key once; replayed uploads never replenish consumed ids', async () => {
  const db = memoryKeys();
  const keys = bundle();
  const published = await publishKeys(db, ALICE, 'a', keys);
  const claims = await Promise.all(Array.from({ length: 8 }, () =>
    claimKeys(db, ALICE, 'a', published.generation)));
  assert.equal(new Set(claims.map((r) => r.preKey.id)).size, 8);
  assert.equal((await publishKeys(db, ALICE, 'a', keys)).preKeyCount, 0);
  assert.equal((await claimKeys(db, ALICE, 'a', published.generation)).preKey, null);
  const replenished = await publishKeys(db, ALICE, 'a', {
    ...keys, preKeys: [{ id: 8, publicKey: publicKey() }]
  });
  assert.equal(replenished.generation, published.generation);
  assert.equal(replenished.preKeyCount, 1);
});

test('claim racing replenishment preserves the added keys', async () => {
  const db = memoryKeys();
  const keys = bundle(1);
  const { generation } = await publishKeys(db, ALICE, 'a', keys);
  const [claimed] = await Promise.all([
    claimKeys(db, ALICE, 'a', generation),
    publishKeys(db, ALICE, 'a', { ...keys, preKeys: [{ id: 1, publicKey: publicKey() }] })
  ]);
  assert.equal(claimed.preKey.id, 0);
  assert.equal((await claimKeys(db, ALICE, 'a', generation)).preKey.id, 1);
});

test('signed key ids cannot be overwritten or rolled back; identity replacement retires its generation', async () => {
  const db = memoryKeys();
  const keys = bundle(1);
  const initial = await publishKeys(db, ALICE, 'a', keys);
  await assert.rejects(publishKeys(db, ALICE, 'a', { ...keys, registrationId: 43 }), { code: 'KEY_CONFLICT' });
  await assert.rejects(publishKeys(db, ALICE, 'a', {
    ...keys, signedPreKey: { ...keys.signedPreKey, publicKey: publicKey() }
  }), { code: 'KEY_CONFLICT' });
  const nextSigned = { id: 2, publicKey: publicKey(), signature: crypto.randomBytes(64).toString('base64') };
  await publishKeys(db, ALICE, 'a', { ...keys, signedPreKey: nextSigned });
  assert.deepEqual((await publishKeys(db, ALICE, 'a', keys)).signedPreKey, nextSigned);
  const replaced = await publishKeys(db, ALICE, 'a', bundle(1));
  assert.notEqual(replaced.generation, initial.generation);
  await assert.rejects(claimKeys(db, ALICE, 'a', initial.generation), { code: 'KEYS_NOT_FOUND' });
});

test('prekey queue and contention are bounded', async () => {
  const db = memoryKeys();
  const keys = bundle(200);
  await publishKeys(db, ALICE, 'a', keys);
  await assert.rejects(publishKeys(db, ALICE, 'a', {
    ...keys, preKeys: [{ id: 200, publicKey: publicKey() }]
  }), { code: 'PREKEY_CAPACITY' });
  db.saveDeviceKeys = async () => false;
  await assert.rejects(publishKeys(db, BOB, 'b', bundle(1)), { code: 'KEYS_BUSY' });
});

test('signed key comparison ignores JSON field order', async () => {
  const db = memoryKeys();
  const keys = bundle(1);
  await publishKeys(db, ALICE, 'a', keys);
  const { signature, publicKey: key, id } = keys.signedPreKey;
  assert.equal((await publishKeys(db, ALICE, 'a', {
    ...keys, signedPreKey: { signature, publicKey: key, id }
  })).preKeyCount, 1);
});

test('a quantum key is never rolled back or overwritten, and goes with a build that has none', async () => {
  const db = memoryKeys();
  const keys = bundle(1);
  const [first, second] = [quantumPreKey(1), quantumPreKey(2)];
  assert.equal(bundleSchema.validate({ ...keys, quantumPreKey: first }).error, undefined);
  await publishKeys(db, ALICE, 'a', keys);
  const publish = async (key) =>
    (await publishKeys(db, ALICE, 'a', { ...keys, quantumPreKey: key })).quantumPreKey;
  assert.deepEqual(await publish(first), first);
  await assert.rejects(publish({ ...quantumPreKey(1) }), { code: 'KEY_CONFLICT' });
  assert.deepEqual(await publish(second), second);
  assert.deepEqual(await publish(first), second);
  const { generation } = await publishKeys(db, ALICE, 'a', keys);
  assert.equal((await claimKeys(db, ALICE, 'a', generation, true)).quantumPreKey, null);
});

async function serviceHarness(t) {
  const db = memoryKeys();
  const users = new Map([ALICE, BOB].map((id) => [id, { user_id: id, username: `user_${id}` }]));
  const noop = () => {};
  const service = new ProfileMs({
    options: parseOptions(['node', 'test']), authDB: db,
    log: { info: noop, warn: noop, error: noop, debug: noop }, memCache: new LocalCache(),
    profileDB: {
      migratePhones: async () => {},
      getByUserId: async (id) => users.get(id) || null,
      updateUser: async (id) => users.delete(id),
      unwatch: async () => {}
    },
    authProvider: {
      verifyAccessKey: async (token) => {
        if (![ALICE, BOB].includes(token)) throw new AuthError(401, 'INVALID_ACCESSKEY', 'Invalid session');
        return { user_id: token, deviceId: token === ALICE ? 'a' : 'b' };
      },
      revokeAll: async () => {}
    }
  });
  await service.init();
  await service.server.ready();
  service.revokeGatewaySessions = async () => {};
  service.revokePushTopics = async () => {};
  t.after(() => service.server.close());
  const inject = (method, url, payload, caller = ALICE) => service.server.inject({
    method, url, payload, headers: { authorization: `Bearer ${caller}` }
  });
  return { service, db, inject, users };
}

test('routes authenticate, bind publishing to the session and disclose only public bundles', async (t) => {
  const { inject } = await serviceHarness(t);
  assert.equal((await inject('GET', `/keys/${ALICE}`, undefined, 'bad')).statusCode, 401);
  assert.equal((await inject('PUT', '/keys/me', { ...bundle(), deviceId: 'b' })).statusCode, 400);
  const published = await inject('PUT', '/keys/me', bundle(1));
  assert.equal(published.statusCode, 200);
  assert.equal(published.json().deviceId, 'a');
  const listed = await inject('GET', `/keys/${ALICE}`, undefined, BOB);
  const device = listed.json().devices[0];
  assert.deepEqual(Object.keys(device).sort(), ['deviceId', 'generation', 'identityKey', 'registrationId', 'signedPreKey']);
  const claim = { deviceId: 'a', generation: device.generation };
  assert.equal((await inject('POST', `/keys/${ALICE}/claim`, claim, BOB)).json().preKey.id, 0);
  assert.equal((await inject('POST', `/keys/${ALICE}/claim`, claim, BOB)).json().preKey, null);
  assert.equal((await inject('POST', `/keys/${BOB}/claim`, claim, BOB)).statusCode, 404);
});

test('only a caller that asks is told of a quantum key: older apps refuse unknown fields', async (t) => {
  const { inject } = await serviceHarness(t);
  const key = quantumPreKey(1);
  assert.deepEqual((await inject('PUT', '/keys/me', { ...bundle(2), quantumPreKey: key })).json().quantumPreKey, key);
  const list = async (query) =>
    (await inject('GET', `/keys/${ALICE}${query}`, undefined, BOB)).json().devices[0];
  const claim = async (more) => (await inject('POST', `/keys/${ALICE}/claim`, {
    deviceId: 'a', generation: (await list('')).generation, ...more
  }, BOB)).json();
  assert.equal('quantumPreKey' in await list(''), false);
  assert.equal('quantumPreKey' in await claim({}), false);
  assert.deepEqual((await list('?quantum=true')).quantumPreKey, key);
  assert.deepEqual((await claim({ quantum: true })).quantumPreKey, key);
  assert.equal('quantumPreKey' in (await inject('PUT', '/keys/me', bundle(1), BOB)).json(), false);
});

test('without a device a claim takes a key of each, in one request (401)', async (t) => {
  const { db, inject } = await serviceHarness(t);
  const url = `/keys/${ALICE}/claim`;
  const claim = async (body) => (await inject('POST', url, body, BOB)).json().devices;
  assert.deepEqual(await claim({}), []);
  const key = quantumPreKey(1);
  const published = (await inject('PUT', '/keys/me', { ...bundle(2), quantumPreKey: key })).json();
  await publishKeys(db, ALICE, 'tablet', bundle(1));
  const byId = (devices) => Object.fromEntries(devices.map((d) => [d.deviceId, d]));
  const first = byId(await claim({ quantum: true }));
  assert.deepEqual(Object.keys(first).sort(), ['a', 'tablet']);
  assert.deepEqual([first.a.preKey.id, first.a.quantumPreKey], [0, key]);
  assert.equal(first.a.generation, published.generation);
  assert.deepEqual([first.tablet.preKey.id, first.tablet.quantumPreKey], [0, null]);
  const second = byId(await claim({}));
  assert.equal('quantumPreKey' in second.a, false);
  assert.deepEqual([second.a.preKey.id, second.tablet.preKey], [1, null]);
  // one of the two alone is a mistake, not a claim of all
  assert.equal((await inject('POST', url, { deviceId: 'a' }, BOB)).statusCode, 400);
  assert.equal((await inject('POST', url, { generation: published.generation }, BOB)).statusCode, 400);
  assert.equal((await inject('POST', '/keys/00000000f/claim', {}, BOB)).statusCode, 404);
});

test('account deletion removes every published device; racing registration cleans itself up', async (t) => {
  const { db, inject, users } = await serviceHarness(t);
  await inject('PUT', '/keys/me', bundle(1));
  await publishKeys(db, ALICE, 'second-device', bundle(1));
  assert.equal((await inject('POST', '/users/me/delete', { confirmation: `DELETE user_${ALICE}` })).statusCode, 200);
  assert.deepEqual(await db.listDeviceKeys(ALICE), []);
  assert.equal((await inject('GET', `/keys/${ALICE}`, undefined, BOB)).statusCode, 404);
  const save = db.saveDeviceKeys;
  db.saveDeviceKeys = async (...args) => {
    const saved = await save(...args);
    users.delete(BOB);
    return saved;
  };
  assert.equal((await inject('PUT', '/keys/me', bundle(1), BOB)).statusCode, 401);
  assert.deepEqual(await db.listDeviceKeys(BOB), []);
});

test('an upload racing the login that signed its phone out withdraws itself (183)', async (t) => {
  const { service, db, inject } = await serviceHarness(t);
  const save = db.saveDeviceKeys;
  db.saveDeviceKeys = async (...args) => {
    const saved = await save(...args);
    service.authProvider.verifyAccessKey = async () => {
      throw new AuthError(401, 'INVALID_ACCESSKEY', 'Signed out');
    };
    return saved;
  };
  assert.equal((await inject('PUT', '/keys/me', bundle(1))).statusCode, 401);
  assert.deepEqual(await db.listDeviceKeys(ALICE), []);
});

test('key publications enforce rate limits', async (t) => {
  const { inject } = await serviceHarness(t);
  const keys = bundle(1);
  for (let i = 0; i < 60; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    assert.equal((await inject('PUT', '/keys/me', keys)).statusCode, 200);
  }
  const limited = await inject('PUT', '/keys/me', keys);
  assert.equal(limited.statusCode, 429);
  assert.equal(limited.json().error.code, 'RATE_LIMITED');
});
