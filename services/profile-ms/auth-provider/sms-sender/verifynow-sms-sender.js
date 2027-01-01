const { Option } = require('commander');
const { VerifyNowClient, RESPONSE } = require('@vendor/message-central');
const { GatewayCodeSmsSender, addCodeTextOptions } = require('./gateway-code-sms-sender');
const { AuthError } = require('../auth-provider');

/**
 * Launch sender (decision 268): Message Central VerifyNow texts from its
 * approved sender (UTOMOB in India) with no DLT registration of ours.
 */
class VerifyNowSmsSender extends GatewayCodeSmsSender {
  // ponytail: VerifyNow's send reply says `timeout: 60`, taken as its resend
  // window; read it from the reply if the first live test says otherwise.
  resendAfterSec = 60;

  #client;

  constructor(context) {
    const {
      verifynowUrl, verifynowCustomerId, verifynowPassword, verifynowEmail, verifynowCountries
    } = context.options;
    if (!verifynowCustomerId || !verifynowPassword) {
      throw new Error('verifynow needs VERIFYNOW_CUSTOMER_ID and VERIFYNOW_PASSWORD');
    }
    super(context, { name: 'verifynow', countries: verifynowCountries });
    this.#client = new VerifyNowClient({
      baseUrl: verifynowUrl,
      customerId: verifynowCustomerId,
      password: verifynowPassword,
      email: verifynowEmail
    });
  }

  async sendCode({ countryCode, mobileNumber }) {
    const { verificationId } = await this.#client.sendOtp({ countryCode, mobileNumber, otpLength: 6 });
    return verificationId;
  }

  async checkCode(ref, code) {
    const result = await this.#client.validateOtp({ verificationId: ref, code });
    switch (result) {
      case RESPONSE.SUCCESS:
        return true;
      case RESPONSE.WRONG_OTP_PROVIDED:
      case RESPONSE.VERIFICATION_FAILED:
        return false;
      case RESPONSE.VERIFICATION_EXPIRED:
        throw new AuthError(410, 'CODE_EXPIRED', 'This code has expired, request a new one');
      case RESPONSE.ALREADY_VERIFIED:
        throw new AuthError(410, 'SESSION_CONSUMED', 'This session was already verified');
      case RESPONSE.MAXIMUM_LIMIT_REACHED:
        throw new AuthError(423, 'SESSION_LOCKED', 'Too many wrong codes, request a new code', {
          scope: 'session'
        });
      default:
        throw new Error(`answered ${result}`);
    }
  }
}

function addOptions(cmd) {
  return addCodeTextOptions(cmd, 'verifynow')
    .option('--verifynow-url <url>', 'VerifyNow API base url', 'https://cpaas.messagecentral.com')
    .addOption(new Option('--verifynow-customer-id <id>', 'Message Central customer id')
      .env('VERIFYNOW_CUSTOMER_ID'))
    .addOption(new Option('--verifynow-password <password>', 'Message Central account password')
      .env('VERIFYNOW_PASSWORD'))
    .addOption(new Option('--verifynow-email <email>', 'Message Central account email')
      .env('VERIFYNOW_EMAIL'))
    .addOption(new Option('--verifynow-countries <codes>', 'calling codes it texts, comma separated')
      .env('VERIFYNOW_COUNTRIES')
      .default('91'));
}

module.exports = {
  code: 'verifynow',
  addOptions,
  Implementation: VerifyNowSmsSender
};
