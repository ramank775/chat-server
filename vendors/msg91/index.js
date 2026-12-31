/* eslint-disable max-classes-per-file */
/**
 * MSG91 OTP Widget, server side only (no widget, SDK or page of theirs): OTPs
 * it makes, texts and checks itself. With its default template no DLT
 * registration of ours is needed.
 * https://docs.msg91.com/otp-widget
 * No dependencies: Node's fetch.
 */

/** The error codes its verify and retry pages document, in the body's `code`. */
const RESPONSE = {
  ALREADY_VERIFIED: 703,
  LIMIT_EXCEEDED: 704,
  INVALID_OTP: 705
};

class Msg91Error extends Error {
  /**
   * @param {string} message
   * @param {{transient?: boolean}} info transient = network or server side
   */
  constructor(message, { transient = false } = {}) {
    super(message);
    this.transient = transient;
  }
}

/** A refusal in one line, for the log. */
function describe({ code, message, error }) {
  return [code, message || error].filter(Boolean).join(' ');
}

class OtpWidgetClient {
  #authKey;

  #widgetId;

  #baseUrl;

  #timeoutMs;

  /**
   * @param {{authKey: string, widgetId: string, baseUrl?: string, timeoutMs?: number}} options
   */
  constructor({ authKey, widgetId, baseUrl = 'https://api.msg91.com', timeoutMs = 10000 }) {
    if (!authKey || !widgetId) {
      throw new Error('MSG91 needs an auth key and a widget id');
    }
    this.#authKey = authKey;
    this.#widgetId = widgetId;
    this.#baseUrl = baseUrl;
    this.#timeoutMs = timeoutMs;
  }

  /**
   * Text a new code to the number.
   * @param {string} identifier calling code and number, digits only
   * @returns {Promise<string>} the request id verifyOtp() takes
   * @throws {Msg91Error}
   */
  async sendOtp(identifier) {
    const body = await this.#post('sendOtp', { identifier });
    if (body.type !== 'success' || !body.message) {
      throw new Msg91Error(`send refused: ${describe(body)}`);
    }
    return String(body.message);
  }

  /**
   * Check a code against a send. The access token a right code returns is
   * for apps that verify on the phone; a server that asked itself needs none.
   * @param {{reqId: string, otp: string}} args
   * @returns {Promise<{verified: boolean, code?: number, reason?: string}>}
   *   code = a RESPONSE code, or another one when the check itself was refused
   * @throws {Msg91Error} the check itself failed
   */
  async verifyOtp({ reqId, otp }) {
    const body = await this.#post('verifyOtp', { reqId, otp });
    // refusals come as HTTP 200 too: only `type` says the code was right
    if (body.type === 'success') return { verified: true };
    return { verified: false, code: Number(body.code), reason: describe(body) };
  }

  async #post(action, params) {
    let res;
    try {
      res = await fetch(new URL(`/api/v5/widget/${action}`, this.#baseUrl), {
        method: 'POST',
        headers: { authkey: this.#authKey, 'content-type': 'application/json' },
        body: JSON.stringify({ widgetId: this.#widgetId, ...params }),
        signal: AbortSignal.timeout(this.#timeoutMs)
      });
    } catch (error) {
      throw new Msg91Error(`unreachable: ${error.message}`, { transient: true });
    }
    if (res.status >= 500) {
      throw new Msg91Error(`HTTP ${res.status}`, { transient: true });
    }
    const body = await res.json().catch(() => null);
    if (!res.ok || !body) {
      throw new Msg91Error(`HTTP ${res.status} ${describe(body || {})}`.trim());
    }
    return body;
  }
}

module.exports = { OtpWidgetClient, Msg91Error, RESPONSE };
