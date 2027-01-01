/* eslint-disable max-classes-per-file */
/* eslint-disable class-methods-use-this */

/**
 * @abstract
 * Pluggable SMS gateway (AUTH_CONTRACT 12)
 */
class ISmsSender {
  /**
   * Decision 424: what the code text behind this reference looks like, for the
   * app to show as a message where the code is typed.
   * @param {string} _ref from start(), of a sender that owns the code
   * @returns {{from: string, text: string} | undefined} undefined = it shows nothing
   */
  // eslint-disable-next-line no-unused-vars
  codeText(_ref) {
    return undefined;
  }

  /**
   * Send an OTP code
   * @param {{phone: string, code: string}} _args
   * @returns {Promise<void>}
   * @throws {SmsGatewayError} unrecoverable (bad number, no credits) -> 502
   * @throws {SmsGatewayUnavailableError} transient (network, gateway 5xx) -> 503
   */
  // eslint-disable-next-line no-unused-vars
  async send(_args) {
    throw new Error('Method not implemented');
  }

  /**
   * Decision 282: a number whose code is fixed (an app reviewer's) sends
   * nothing, so the service spends no SMS budget on it.
   * @param {string} _phone E.164
   * @returns {Promise<boolean>}
   */
  // eslint-disable-next-line no-unused-vars, class-methods-use-this
  async isFixedCode(_phone) {
    return false;
  }

  /* eslint-disable-next-line no-empty-function */
  async init() {}

  /* eslint-disable-next-line no-empty-function */
  async dispose() {}
}

class SmsGatewayError extends Error {
  code = 'SMS_GATEWAY_ERROR';
}

class SmsGatewayUnavailableError extends Error {
  code = 'SMS_GATEWAY_UNAVAILABLE';
}

/**
 * AUTH_CONTRACT 12 message template, kept under 160 chars (one SMS segment)
 * @param {string} code
 * @returns {string}
 */
function otpMessage(code) {
  return `Your Vartalap code is ${code}. Expires in 10 minutes. Do not share.`;
}

module.exports = {
  ISmsSender,
  SmsGatewayError,
  SmsGatewayUnavailableError,
  otpMessage
};
