const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Implementation: OtpProvider } = require('../services/profile-ms/auth-provider/self-hosted-otp-auth-provider');
const { Implementation: VerifyNowSender } = require('../services/profile-ms/auth-provider/sms-sender/verifynow-sms-sender');
const {
  isPlaceholder, parsePlaceholderFile
} = require('../services/profile-ms/auth-provider/sms-sender/gateway-code-sms-sender');

/** A stand-in VerifyNow: tokens, sends and checks, as its API page shows them. */
async function fakeVerifyNow() {
  const state = { calls: [], codes: new Map(), tokens: 0, expireNextToken: false, expired: new Set() };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const q = Object.fromEntries(url.searchParams);
    state.calls.push({ method: req.method, path: url.pathname, q, authToken: req.headers.authtoken });
    const reply = (status, body) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (url.pathname === '/auth/v1/authentication/token') {
      state.tokens += 1;
      return reply(200, { status: 200, token: `t${state.tokens}` });
    }
    if (req.headers.authtoken !== `t${state.tokens}` || state.expireNextToken) {
      state.expireNextToken = false;
      return reply(401, { responseCode: 401, message: 'UNAUTHORIZED' });
    }
    if (url.pathname === '/verification/v3/send' && req.method === 'POST') {
      const id = String(1000 + state.codes.size);
      state.codes.set(id, '123456');
      return reply(200, { responseCode: 200, message: 'SUCCESS', data: { verificationId: id, responseCode: '200', timeout: '60' } });
    }
    if (url.pathname === '/verification/v3/validateOtp' && req.method === 'GET') {
      if (state.expired.has(q.verificationId)) {
        return reply(400, { responseCode: 705, message: 'VERIFICATION_EXPIRED', data: { responseCode: '705' } });
      }
      if (state.codes.get(q.verificationId) !== q.code) {
        return reply(400, { responseCode: 702, message: 'WRONG_OTP_PROVIDED', data: { responseCode: '702' } });
      }
      return reply(200, { responseCode: 200, message: 'SUCCESS', data: { responseCode: '200', verificationStatus: 'VERIFICATION_COMPLETED' } });
    }
    return reply(404, {});
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  return { state, url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

function harness(url, extra = {}) {
  const sessions = new Map();
  const log = { error() {}, warn() {}, debug() {}, info() {} };
  const options = {
    smsSender: 'verifynow',
    verifynowUrl: url,
    verifynowCustomerId: 'C-TEST',
    verifynowPassword: 'pa55',
    verifynowEmail: '',
    verifynowCountries: '91',
    ...extra
  };
  const smsSender = new VerifyNowSender({ options, log });
  const context = {
    options,
    log,
    smsSender,
    authDB: {
      getActiveOtpSession: async () => null,
      createOtpSession: async (session) => sessions.set(session.sessionId, session),
      getOtpSession: async (id) => sessions.get(id),
      updateOtpSession: async (id, updates) => Object.assign(sessions.get(id), updates),
      incrementOtpAttempts: async (id) => {
        sessions.get(id).attempts += 1;
        return sessions.get(id);
      },
      consumeOtpSession: async (id) => {
        const session = sessions.get(id);
        if (session.consumed) return null;
        session.consumed = true;
        return session;
      }
    }
  };
  return { sessions, smsSender, provider: new OtpProvider(context) };
}

const ONE = { phone: '+919000000001', phoneKey: 'key-one' };

test('VerifyNow makes and checks the code; our session keeps only its reference', async (t) => {
  const vn = await fakeVerifyNow();
  t.after(vn.close);
  const { sessions, provider } = harness(vn.url);

  const started = await provider.startOtp({ ...ONE, deviceId: 'd1' });
  assert.equal(started.resendAfterSec, 60);
  const session = sessions.get(started.sessionId);
  assert.equal(session.gatewayRef, '1000');
  assert.equal(session.codeHash, undefined, 'no code of ours to hash');
  const [token, send] = vn.state.calls;
  assert.equal(token.q.key, Buffer.from('pa55').toString('base64'));
  assert.deepEqual(
    { ...send.q, authToken: send.authToken },
    { countryCode: '91', customerId: 'C-TEST', flowType: 'SMS', mobileNumber: '9000000001', otpLength: '6', authToken: 't1' }
  );

  // a wrong code costs an attempt; an expired token is fetched again once
  vn.state.expireNextToken = true;
  await assert.rejects(provider.verifyOtp({ sessionId: started.sessionId, code: '000000', deviceId: 'd1' }), {
    code: 'INVALID_CODE'
  });
  assert.equal(session.attempts, 1);
  assert.equal(vn.state.tokens, 2);

  // resend: a new send, a new reference, the budget runs first
  session.resendAfter = new Date(0);
  let budgets = 0;
  await provider.resendOtp(started.sessionId, ONE, async () => { budgets += 1; });
  assert.equal(budgets, 1);
  assert.equal(session.gatewayRef, '1001');

  // VerifyNow's own expiry is not a wrong code: no attempt spent
  vn.state.expired.add('1001');
  await assert.rejects(provider.verifyOtp({ sessionId: started.sessionId, code: '123456', deviceId: 'd1' }), {
    code: 'CODE_EXPIRED'
  });
  assert.equal(session.attempts, 1);
  vn.state.expired.clear();

  assert.deepEqual(await provider.verifyOtp({ sessionId: started.sessionId, code: '123456', deviceId: 'd1' }), {
    phoneKey: 'key-one', deviceId: 'd1', userId: null
  });
});

test('a number outside VERIFYNOW_COUNTRIES gets no send, and no session', async (t) => {
  const vn = await fakeVerifyNow();
  t.after(vn.close);
  const { sessions, provider } = harness(vn.url);
  await assert.rejects(provider.startOtp({ phone: '+15550000001', phoneKey: 'k', deviceId: 'd1' }), {
    code: 'SMS_GATEWAY_ERROR'
  });
  assert.equal(vn.state.calls.length, 0);
  assert.equal(sessions.size, 0);
});

/** A stand-in Telegram Bot API: records sendMessage bodies. */
async function fakeTelegram() {
  const messages = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      messages.push({ path: req.url, body: JSON.parse(body || '{}') });
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
    });
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  return { messages, url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

test('placeholder numbers are the robots\' and nobody\'s (decision 280)', () => {
  ['+919876543210', '+911234567890', '+910000000000', '+919999999999', '+915551234567']
    .forEach((phone) => assert.equal(isPlaceholder(phone), true, phone));
  ['+919812345678', '+919000000001', '+916000012345', '+15550100123', '+447700900123']
    .forEach((phone) => assert.equal(isPlaceholder(phone), false, phone));
});

test('a placeholder number\'s code goes to Telegram, never to VerifyNow (decision 280)', async (t) => {
  const vn = await fakeVerifyNow();
  const tg = await fakeTelegram();
  t.after(() => { vn.close(); tg.close(); });
  const { sessions, provider } = harness(vn.url, {
    telegramApiUrl: tg.url, telegramBotToken: 'bot-token', telegramChatId: '42'
  });
  const robot = { phone: '+919876543210', phoneKey: 'key-robot' };

  const started = await provider.startOtp({ ...robot, deviceId: 'd1' });
  assert.equal(vn.state.calls.length, 0, 'no paid SMS');
  assert.equal(tg.messages.length, 1);
  assert.equal(tg.messages[0].path, '/botbot-token/sendMessage');
  assert.equal(tg.messages[0].body.chat_id, '42');
  const [, code] = tg.messages[0].body.text.split(': ');
  assert.match(code, /^\d{6}$/);
  assert.ok(!sessions.get(started.sessionId).gatewayRef.includes(code), 'the reference keeps a hash only');

  const wrong = code === '000000' ? '111111' : '000000';
  await assert.rejects(provider.verifyOtp({ sessionId: started.sessionId, code: wrong, deviceId: 'd1' }), {
    code: 'INVALID_CODE'
  });
  assert.deepEqual(await provider.verifyOtp({ sessionId: started.sessionId, code, deviceId: 'd1' }), {
    phoneKey: 'key-robot', deviceId: 'd1', userId: null
  });

  // a real number still goes to VerifyNow
  await provider.startOtp({ ...ONE, deviceId: 'd2' });
  assert.ok(vn.state.calls.some((call) => call.path === '/verification/v3/send'));
});

test('without Telegram a placeholder number gets nothing, and no session (decision 280)', async (t) => {
  const vn = await fakeVerifyNow();
  t.after(vn.close);
  const { sessions, provider } = harness(vn.url);
  await assert.rejects(provider.startOtp({ phone: '+919876543210', phoneKey: 'k', deviceId: 'd1' }), {
    code: 'SMS_GATEWAY_ERROR'
  });
  assert.equal(vn.state.calls.length, 0);
  assert.equal(sessions.size, 0);
});

test('the placeholder file: one number a line, comments, 10 digits mean +91, an optional fixed code (280, 282)', () => {
  const numbers = parsePlaceholderFile(
    '# robots\n+919812345678  # pre-launch\n\n98123-45679\n+15550100123\n+919876543210 246810 # reviewers\n+919812345670 12ab\n'
  );
  assert.deepEqual(Object.fromEntries(numbers), {
    '+919812345678': null,
    '+919812345679': null,
    '+15550100123': null,
    '+919876543210': '246810',
    '+919812345670': null
  });
});

test('a number with a fixed code calls neither VerifyNow nor Telegram (decision 282)', async (t) => {
  const vn = await fakeVerifyNow();
  const tg = await fakeTelegram();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'placeholders-'));
  const file = path.join(dir, 'placeholder-numbers.txt');
  t.after(() => { vn.close(); tg.close(); fs.rmSync(dir, { recursive: true }); });
  fs.writeFileSync(file, '+919876543210 246810 # app reviewers\n');
  const { provider, smsSender } = harness(vn.url, {
    telegramApiUrl: tg.url, telegramBotToken: 'bot-token', telegramChatId: '42', placeholderNumbersFile: file
  });
  const reviewer = { phone: '+919876543210', phoneKey: 'key-reviewer' };
  assert.equal(await smsSender.isFixedCode(reviewer.phone), true);
  assert.equal(await smsSender.isFixedCode(ONE.phone), false);

  const started = await provider.startOtp({ ...reviewer, deviceId: 'd1' });
  await assert.rejects(provider.verifyOtp({ sessionId: started.sessionId, code: '123456', deviceId: 'd1' }), {
    code: 'INVALID_CODE'
  });
  assert.deepEqual(await provider.verifyOtp({ sessionId: started.sessionId, code: '246810', deviceId: 'd1' }), {
    phoneKey: 'key-reviewer', deviceId: 'd1', userId: null
  });
  assert.equal(vn.state.calls.length, 0, 'VerifyNow never called, not even to check');
  assert.equal(tg.messages.length, 0, 'nothing to Telegram');
});

test('a number in the placeholder file goes to Telegram; an edit applies at the next send (decision 280)', async (t) => {
  const vn = await fakeVerifyNow();
  const tg = await fakeTelegram();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'placeholders-'));
  const file = path.join(dir, 'placeholder-numbers.txt');
  t.after(() => { vn.close(); tg.close(); fs.rmSync(dir, { recursive: true }); });
  fs.writeFileSync(file, '+919812345678 # a robot\n');
  const { provider } = harness(vn.url, {
    telegramApiUrl: tg.url, telegramBotToken: 'bot-token', telegramChatId: '42', placeholderNumbersFile: file
  });
  const listed = { phone: '+919812345678', phoneKey: 'key-listed' };
  const sends = () => vn.state.calls.filter((call) => call.path === '/verification/v3/send').length;

  await provider.startOtp({ ...listed, deviceId: 'd1' });
  assert.equal(tg.messages.length, 1);
  assert.equal(sends(), 0);

  fs.writeFileSync(file, '# nobody\n');
  await provider.startOtp({ ...listed, deviceId: 'd2' });
  assert.equal(sends(), 1, 'taken off the list: a real SMS again');

  fs.rmSync(file);
  await provider.startOtp({ ...ONE, deviceId: 'd3' });
  assert.equal(sends(), 2, 'no file: only the built-in rules');
});
