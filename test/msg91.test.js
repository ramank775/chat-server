const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Command } = require('commander');
const msg91 = require('../services/profile-ms/auth-provider/sms-sender/msg91-sms-sender');
const verifynow = require('../services/profile-ms/auth-provider/sms-sender/verifynow-sms-sender');

const { Implementation: Msg91Sender } = msg91;

const PHONE = '+919000000001';

/**
 * A stand-in MSG91 OTP Widget, answering as docs.msg91.com/otp-widget shows:
 * refusals are HTTP 200 with `type: error`.
 */
async function fakeMsg91(t) {
  const state = { calls: [], reply: null };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      state.calls.push({ method: req.method, path: req.url, authkey: req.headers.authkey, body });
      const reply = (status, data) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
      if (state.reply) return reply(...state.reply);
      if (req.url === '/api/v5/widget/sendOtp') return reply(200, { type: 'success', message: '35686b674f75' });
      if (body.otp === '123456') return reply(200, { type: 'success', message: 'a.jwt' });
      return reply(200, { code: 705, type: 'error', message: 'invalid otp' });
    });
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => server.close());
  return { state, url: `http://127.0.0.1:${server.address().port}` };
}

function sender(url, extra = {}) {
  const logs = [];
  const log = (line) => logs.push(line);
  const options = {
    msg91Url: url, msg91AuthKey: 'k3y', msg91WidgetId: 'w1', msg91Countries: '91', ...extra
  };
  return { logs, sms: new Msg91Sender({ options, log: { error: log, warn: log, info: log, debug: log } }) };
}

test('MSG91 makes and checks the code; we keep its request id', async (t) => {
  const { state, url } = await fakeMsg91(t);
  const { sms } = sender(url);
  assert.equal(sms.ownsCode, true);

  const ref = await sms.start({ phone: PHONE });
  assert.equal(ref, '35686b674f75');
  assert.equal(await sms.check(ref, '000000'), false);
  assert.equal(await sms.check(ref, '123456'), true);
  assert.deepEqual(state.calls, [
    { method: 'POST', path: '/api/v5/widget/sendOtp', authkey: 'k3y', body: { widgetId: 'w1', identifier: '919000000001' } },
    { method: 'POST', path: '/api/v5/widget/verifyOtp', authkey: 'k3y', body: { widgetId: 'w1', reqId: ref, otp: '000000' } },
    { method: 'POST', path: '/api/v5/widget/verifyOtp', authkey: 'k3y', body: { widgetId: 'w1', reqId: ref, otp: '123456' } }
  ]);
});

test('a refused send gives no reference, whatever its HTTP status', async (t) => {
  const { state, url } = await fakeMsg91(t);
  const { sms, logs } = sender(url);
  const refusals = [
    [[200, { type: 'error', status: 'fail', message: 'Invalid Captcha Token.', hasError: true }], 'SMS_GATEWAY_ERROR'],
    [[200, { code: '201', type: 'error', message: 'AuthenticationFailure' }], 'SMS_GATEWAY_ERROR'],
    [[200, { type: 'success' }], 'SMS_GATEWAY_ERROR'],
    [[400, { error: 'Widget Not Found !' }], 'SMS_GATEWAY_ERROR'],
    [[503, {}], 'SMS_GATEWAY_UNAVAILABLE']
  ];
  await refusals.reduce(async (before, [reply, code]) => {
    await before;
    state.reply = reply;
    await assert.rejects(sms.start({ phone: PHONE }), { code }, JSON.stringify(reply));
  }, null);
  // the reason is in the log, for the operator; the key and the number are not
  assert.match(logs[0], /Invalid Captcha Token/);
  assert.ok(!logs.join().includes('k3y') && !logs.join().includes('9000000001'));

  await assert.rejects(sender('http://127.0.0.1:1').sms.start({ phone: PHONE }), { code: 'SMS_GATEWAY_UNAVAILABLE' });
});

test('only a wrong code counts as one: anything else never signs in and costs no attempt', async (t) => {
  const { state, url } = await fakeMsg91(t);
  const { sms } = sender(url);
  const answers = [
    [[200, { code: 703, type: 'error', message: 'otp already verifed' }], 'SESSION_CONSUMED'],
    [[200, { code: 704, type: 'error', message: 'verification limit exceeded' }], 'SESSION_LOCKED'],
    [[200, { code: 401, type: 'error', message: 'AuthenticationFailure' }], 'SMS_GATEWAY_UNAVAILABLE'],
    [[200, {}], 'SMS_GATEWAY_UNAVAILABLE'],
    [[500, {}], 'SMS_GATEWAY_UNAVAILABLE']
  ];
  await answers.reduce(async (before, [reply, code]) => {
    await before;
    state.reply = reply;
    await assert.rejects(sms.check('ref', '123456'), { code }, JSON.stringify(reply));
  }, null);
});

test('reviewers, robots and other countries never reach MSG91 (decisions 280, 282)', async (t) => {
  const { state, url } = await fakeMsg91(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'placeholders-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const file = path.join(dir, 'placeholder-numbers.txt');
  fs.writeFileSync(file, '+919876543210 246810\n');
  const { sms } = sender(url, { placeholderNumbersFile: file });

  assert.equal(await sms.isFixedCode('+919876543210'), true);
  const ref = await sms.start({ phone: '+919876543210' });
  assert.equal(await sms.check(ref, '246810'), true);
  assert.equal(await sms.check(ref, '123456'), false);
  await assert.rejects(sms.start({ phone: '+919999999999' }), { code: 'SMS_GATEWAY_ERROR' });
  await assert.rejects(sms.start({ phone: '+15550100123' }), { code: 'SMS_GATEWAY_ERROR' });
  assert.equal(state.calls.length, 0);
});

test('each gateway has the look of its own text, both parts or none (decision 424)', () => {
  const made = (gateway, env) => {
    const all = {
      MSG91_AUTH_KEY: 'k', MSG91_WIDGET_ID: 'w', VERIFYNOW_CUSTOMER_ID: 'c', VERIFYNOW_PASSWORD: 'p', ...env
    };
    Object.assign(process.env, all);
    try {
      const options = gateway.addOptions(new Command()).parse([], { from: 'user' }).opts();
      return new gateway.Implementation({ options, log: {} }).codeText;
    } finally {
      Object.keys(all).forEach((name) => delete process.env[name]);
    }
  };
  const env = {
    MSG91_SMS_FROM: 'CP-CInfoS-S', MSG91_SMS_TEXT: 'Hello, ••••••', VERIFYNOW_SMS_FROM: 'UTOMOB', VERIFYNOW_SMS_TEXT: 'Code ••••••'
  };
  assert.deepEqual(made(msg91, env), { from: 'CP-CInfoS-S', text: 'Hello, ••••••' });
  assert.deepEqual(made(verifynow, env), { from: 'UTOMOB', text: 'Code ••••••' });
  assert.equal(made(msg91, { MSG91_SMS_FROM: 'CP-CInfoS-S' }), undefined);
  assert.equal(made(msg91, {}), undefined);
});
