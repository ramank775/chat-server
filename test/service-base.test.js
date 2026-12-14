const test = require('node:test');
const assert = require('node:assert');
const Joi = require('joi');
const { ServiceBase } = require('../libs/service-base');
const { HttpServiceBase, initHttpResource } = require('../libs/http-service-base');

test('the startup line hides every secret option', async () => {
  const lines = [];
  const log = { info: (m) => lines.push(m), error: () => {} };
  const options = {
    phonePepper: 'pepper-value',
    natsAuthPass: 'nats-pass-value',
    natsAuthJwt: 'nats-jwt-value',
    otpEncryptionKey: 'otp-key-value',
    pgUrl: 'postgres://vartalap:pg-pass-value@postgres:5432/chat',
    port: 8000
  };
  await new ServiceBase({ options, log }).run();
  assert.doesNotMatch(lines[0], /pepper-value|nats-pass-value|nats-jwt-value|otp-key-value|pg-pass-value/);
  assert.match(lines[0], /"port":8000/);
});

test('a failed request is logged with its code and the refused fields, never their values', async (t) => {
  const noop = () => {};
  const lines = [];
  const context = await initHttpResource({
    options: { port: 0, host: '127.0.0.1' },
    log: { info: (m) => lines.push(m), error: noop, warn: noop, debug: noop },
    statsClient: { increment: noop, timing: noop }
  });
  const service = new HttpServiceBase(context);
  await service.init();
  service.addRoute('/upload', 'GET', async () => ({ ok: true }), {
    validate: { query: Joi.object({ size: Joi.number().max(26214400).required() }) }
  });
  await service.server.ready();
  t.after(() => service.server.close());

  const refused = await service.server.inject({ method: 'GET', url: '/upload?size=31457280' });
  assert.strictEqual(refused.statusCode, 400);
  await service.server.inject({ method: 'GET', url: '/upload?size=10' });
  await service.server.inject({ method: 'GET', url: '/nowhere' });

  const failures = lines.filter((l) => l.includes(' -> '));
  assert.deepStrictEqual(failures, [
    'GET /upload -> 400 validation_failed (size number.max)',
    'GET /nowhere -> 404 NOT_FOUND'
  ]);
  assert.doesNotMatch(failures.join('\n'), /31457280/);
});
