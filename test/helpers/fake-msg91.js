const http = require('node:http');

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

module.exports = { fakeMsg91 };
