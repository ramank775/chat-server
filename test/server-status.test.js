const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { TEST_DB } = require('./helpers/db');
const { startProfileMs, signup } = require('./helpers/profile-ms');
const { serverStatus } = require('../services/server-status');

// decision 322: what `vartalap status` prints
let app;
before(async () => {
  app = await startProfileMs('profile_ms_test_server_status');
});
after(async () => {
  await app.stop();
});

test('counts users, signed-in devices and the sockets connected', async () => {
  await signup(app, { phone: '+919400000001' });
  await signup(app, { phone: '+919400000002' });
  const sockets = [{ here: true, appBuild: '101' }, { appBuild: '101' }, {}];

  const status = await serverStatus(app.server.context, sockets);

  assert.equal(status.database, TEST_DB);
  assert.deepEqual(status.users, { total: 2, day: 2, week: 2, deleted: 0 });
  assert.deepEqual(status.devices, { signedIn: 2, connected: 3, onScreen: 1 });
  assert.deepEqual(status.appBuilds, { 101: 2, unknown: 1 });
});
