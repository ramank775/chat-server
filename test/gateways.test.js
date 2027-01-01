const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Implementation: Gateways } = require('../services/profile-ms/auth-provider/sms-sender/gateways-sms-sender');
const { fakeMsg91 } = require('./helpers/fake-msg91');
const { startProfileMs } = require('./helpers/profile-ms');

const INDIA = '+919000000001';
const US = '+12025550123';

function fileOf(t, content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateways-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const file = path.join(dir, 'gateways.json');
  fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  return file;
}

/** Two ids for India and one for the US, on one MSG91 account. */
const entries = (url) => [
  { id: 'in-1', gateway: 'msg91', countries: ['91'], widgetId: 'w-in-1', url, sms: { from: 'ONE', text: 'one ••••••' } },
  { id: 'us', gateway: 'msg91', countries: ['1'], widgetId: 'w-us', url },
  { id: 'in-2', gateway: 'msg91', countries: ['91', '977'], widgetId: 'w-in-2', url, sms: { from: 'TWO', text: 'two ••••••' } }
];

function sender(t, content) {
  const log = () => {};
  return new Gateways({
    options: { smsGatewaysFile: fileOf(t, content), msg91AuthKey: 'shared' },
    log: { error: log, warn: log, info: log, debug: log }
  });
}

test('the gateways of a number\'s country take turns, each with its own id and text', async (t) => {
  const { state, url } = await fakeMsg91(t);
  const sms = sender(t, entries(url));
  const refs = [
    await sms.start({ phone: INDIA }),
    await sms.start({ phone: INDIA }),
    await sms.start({ phone: INDIA }),
    await sms.start({ phone: US })
  ];

  assert.deepEqual(state.calls.map((c) => c.body.widgetId), ['w-in-1', 'w-in-2', 'w-in-1', 'w-us']);
  assert.ok(state.calls.every((c) => c.authkey === 'shared'), 'what an entry leaves out is the shared one');
  assert.deepEqual(refs.map((r) => sms.codeText(r)?.from), ['ONE', 'TWO', 'ONE', undefined]);

  // a code is checked where it was made
  assert.equal(await sms.check(refs[1], '123456'), true);
  assert.equal(await sms.check(refs[1], '000000'), false);
  assert.deepEqual(state.calls.slice(-2).map((c) => c.body.widgetId), ['w-in-2', 'w-in-2']);
  await assert.rejects(sms.check('gone:35686b674f75', '123456'), { code: 'SESSION_EXPIRED' });
});

test('a country nobody texts is refused, and nothing is sent', async (t) => {
  const { state, url } = await fakeMsg91(t);
  await assert.rejects(sender(t, entries(url)).start({ phone: '+447700900123' }), { code: 'SMS_GATEWAY_ERROR' });
  assert.equal(state.calls.length, 0);
});

test('a resend goes through the other gateway; one that fails hands over', async (t) => {
  const { state, url } = await fakeMsg91(t);
  const sms = sender(t, entries(url));
  const ref = await sms.start({ phone: INDIA });
  const again = await sms.start({ phone: INDIA, previous: ref });
  const third = await sms.start({ phone: INDIA, previous: again });
  assert.deepEqual([ref, again, third].map((r) => r.split(':')[0]), ['in-1', 'in-2', 'in-1']);

  const broken = [{ ...entries(url)[0], url: 'http://127.0.0.1:1' }, entries(url)[2]];
  const limping = sender(t, broken);
  assert.match(await limping.start({ phone: INDIA }), /^in-2:/);
  assert.match(await limping.start({ phone: INDIA }), /^in-2:/);
  state.reply = [200, { type: 'error', message: 'no balance' }];
  await assert.rejects(limping.start({ phone: INDIA }), { code: 'SMS_GATEWAY_ERROR' }, 'all of them failed');
});

test('a mistake in the file stops the start, and says where', (t) => {
  const good = entries('http://127.0.0.1:1')[0];
  const cases = [
    ['{', /JSON/],
    [[], /must be a list/],
    [[{ ...good, id: 'In 1' }], /"id" must be/],
    [[good, good], /every "id" must be different/],
    [[{ ...good, gateway: 'telegram' }], /in-1: "gateway" must be one of verifynow, msg91/],
    [[{ ...good, countries: [] }], /in-1: "countries"/],
    [[{ ...good, countries: ['+91'] }], /in-1: "countries"/],
    [[{ ...good, widgetID: 'x' }], /in-1: msg91 has no "widgetID"/],
    [[{ ...good, widgetId: undefined }], /in-1: msg91 needs/],
    [[{ ...good, sms: { from: 'ONE' } }], /in-1: "sms" must have/]
  ];
  cases.forEach(([content, error]) => assert.throws(() => sender(t, content), error, String(error)));
});

test('sign-in through the list: the reply carries the text of the gateway that sent', async (t) => {
  const { url } = await fakeMsg91(t);
  const app = await startProfileMs('profile_ms_test_gateways', {
    flags: [
      '--sms-sender=gateways', `--sms-gateways-file=${fileOf(t, entries(url))}`,
      '--msg91-auth-key=shared', `--phone-pepper=${'ab'.repeat(32)}`
    ]
  });
  t.after(() => app.stop());
  const post = async (route, payload) => {
    const res = await app.inject({ method: 'POST', url: `/auth/otp/${route}`, payload });
    return { ...JSON.parse(res.payload), http: res.statusCode };
  };
  const sent = await post('send', { phone: INDIA, deviceId: 'd1' });
  assert.deepEqual(sent.sms, { from: 'ONE', text: 'one ••••••' });
  const twice = await post('send', { phone: INDIA, deviceId: 'd1' });
  assert.deepEqual([twice.sessionId, twice.sms], [sent.sessionId, sent.sms], 'a double tap sends and changes nothing');

  await app.db.collection('otp_sessions').updateOne({ sessionId: sent.sessionId }, { $set: { resendAfter: new Date(0) } });
  const again = await post('resend', { sessionId: sent.sessionId, phone: INDIA });
  assert.deepEqual(again.sms, { from: 'TWO', text: 'two ••••••' });
  assert.equal((await post('verify', { sessionId: sent.sessionId, code: '000000', deviceId: 'd1' })).http, 401);
  assert.equal((await post('verify', { sessionId: sent.sessionId, code: '123456', deviceId: 'd1' })).http, 200);

  const us = await post('send', { phone: US, deviceId: 'd2' });
  assert.equal(us.http, 200);
  assert.equal('sms' in us, false, 'a gateway without a text');
});
