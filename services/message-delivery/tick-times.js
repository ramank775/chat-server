const { FRAME_CLASS, frameClass } = require('../../libs/v3-envelope');

/** Past this the reader's phone was off or offline: counted, not timed. */
const LATE_MS = 10 * 60 * 1000;

/** Nearest rank over a sorted array. */
const rank = (sorted, q) => sorted[Math.ceil(q * sorted.length) - 1];

/** Whether a device of the envelope's reader is among the subjects. */
const toReader = ({ envelope, recipients }) =>
  !!envelope.peer && recipients.some((subject) => subject.startsWith(`${envelope.peer}:`));

/**
 * How long a sender waits for the double tick in a 1:1 chat: from the server's
 * stamp on a message to its stamp on the first receipt that comes back from the
 * reader. Kept in memory, reported as counts and times only: no user, no chat.
 *
 * An estimate. A receipt's content is sealed, so which message it answers is
 * not known here:
 * - of several messages sent before the first receipt, only the oldest is timed;
 * - a receipt for a group message also travels 1:1, and can stop the clock.
 * ponytail: one process sees a chat's messages and its receipts, which holds
 * for the monolith and for a topic partitioned by channel.
 */
class TickTimes {
  /** `author:reader` -> the oldest message no receipt has answered yet */
  #waiting = new Map();

  #times = { socket: [], push: [] };

  #late = 0;

  /** An envelope on its way to `recipients`: a 1:1 message starts a clock. */
  sent(event) {
    const { senderUserId, peer, flags, serverTimestampMs: ts } = event.envelope;
    if (!event.wakes || frameClass(flags) !== FRAME_CLASS.MESSAGE) return;
    if (peer === senderUserId || !toReader(event)) return;
    const key = `${senderUserId}:${peer}`;
    if (!this.#waiting.has(key)) this.#waiting.set(key, { ts, route: 'socket' });
  }

  /**
   * The message was not left to an open socket: a push wakes the phone. (A
   * socket that took it and never answered stays `socket`: it is that route
   * which is slow, the gateway's wake 3 s later included.)
   */
  pushed(event) {
    const { senderUserId, peer, serverTimestampMs: ts } = event.envelope;
    const waiting = this.#waiting.get(`${senderUserId}:${peer}`);
    if (waiting?.ts === ts && toReader(event)) waiting.route = 'push';
  }

  /** Any envelope: a 1:1 receipt stops the clock of the message it answers. */
  received({ envelope }) {
    if (!envelope.peer || frameClass(envelope.flags) !== FRAME_CLASS.RECEIPT) return;
    const key = `${envelope.peer}:${envelope.senderUserId}`;
    const waiting = this.#waiting.get(key);
    if (!waiting) return;
    this.#waiting.delete(key);
    const ms = Math.max(0, envelope.serverTimestampMs - waiting.ts);
    if (ms > LATE_MS) this.#late += 1;
    else this.#times[waiting.route].push(ms);
  }

  /** What was measured since the last call; null when no message was. */
  take(now = Date.now()) {
    this.#waiting.forEach(({ ts }, key) => {
      if (now - ts <= LATE_MS) return;
      this.#waiting.delete(key);
      this.#late += 1;
    });
    const { socket, push } = this.#times;
    const late = this.#late;
    this.#times = { socket: [], push: [] };
    this.#late = 0;
    if (!socket.length && !push.length && !late) return null;
    const summary = (times) => {
      if (!times.length) return { count: 0 };
      times.sort((a, b) => a - b);
      return { count: times.length, medianMs: rank(times, 0.5), p95Ms: rank(times, 0.95) };
    };
    return { socket: summary(socket), push: summary(push), late };
  }
}

module.exports = { TickTimes, LATE_MS };
