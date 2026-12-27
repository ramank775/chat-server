const assert = require('node:assert');
const { test } = require('node:test');
const { ENVELOPE_FLAG, FRAME_CLASS, classFlags } = require('../../../libs/v3-envelope');
const { DEVICE_1, DEVICE_2 } = require('../../connection-gateway/test/helper');
const { TickTimes, LATE_MS } = require('../tick-times');
const { envelopeEvent } = require('./helper');

const ALICE = '00000000a';
const BOB = '00000000b';
const RECEIPT = classFlags(FRAME_CLASS.RECEIPT);

const message = (ts, extra = {}) => envelopeEvent({
  senderUserId: ALICE, peer: BOB, recipients: [`${BOB}:${DEVICE_1}`], serverTimestampMs: ts, ...extra
});
const receipt = (ts, extra = {}) => envelopeEvent({
  senderUserId: BOB, peer: ALICE, flags: RECEIPT, serverTimestampMs: ts, ...extra
});

test('the oldest unanswered message to the first receipt back, by route', () => {
  const times = new TickTimes();
  [100, 300, 200, 5000].forEach((ms, i) => {
    times.sent(message(i * 10000));
    times.sent(message(i * 10000 + 50)); // answered by the same receipt
    times.received(receipt(i * 10000 + ms));
    times.received(receipt(i * 10000 + ms + 1000)); // the read one: nothing waits
  });
  const woken = message(90000);
  times.sent(woken);
  times.pushed(message(80000)); // another message's wake
  times.pushed(woken);
  times.received(receipt(92000));

  assert.deepStrictEqual(times.take(92000), {
    socket: { count: 4, medianMs: 200, p95Ms: 5000 },
    push: { count: 1, medianMs: 2000, p95Ms: 2000 },
    late: 0
  });
  assert.strictEqual(times.take(92000), null, 'each measured once');
});

test('no receipt within 10 minutes is late, not slow, and is forgotten', () => {
  const times = new TickTimes();
  times.sent(message(0));
  assert.strictEqual(times.take(LATE_MS), null, 'still waiting');
  assert.deepStrictEqual(
    times.take(LATE_MS + 1),
    { socket: { count: 0 }, push: { count: 0 }, late: 1 }
  );
  times.received(receipt(LATE_MS + 2));
  assert.strictEqual(times.take(LATE_MS + 2), null, 'counted once');

  times.sent(message(0));
  times.received(receipt(LATE_MS + 1));
  assert.strictEqual(times.take(LATE_MS + 1).late, 1, 'and when its receipt comes before the report');
});

test('only a 1:1 message its reader has a device for starts the clock', () => {
  const times = new TickTimes();
  times.sent(message(0, { peer: '' })); // a group
  times.sent(message(0, { flags: ENVELOPE_FLAG.SILENT }));
  times.sent(message(0, { flags: classFlags(FRAME_CLASS.MUTATION) }));
  times.sent(message(0, { peer: ALICE, recipients: [`${ALICE}:${DEVICE_2}`] })); // to oneself
  times.sent(message(0, { recipients: [`${ALICE}:${DEVICE_2}`] })); // bob has no device
  assert.strictEqual(times.take(LATE_MS + 1), null);
});
