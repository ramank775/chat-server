const { Option } = require('commander');
const { OtpWidgetClient, RESPONSE } = require('@vendor/msg91');
const { GatewayCodeSmsSender, addCodeTextOptions } = require('./gateway-code-sms-sender');
const { AuthError } = require('../auth-provider');

/**
 * MSG91's OTP Widget called from here only: the app never sees MSG91. Its
 * default template needs no DLT registration of ours; its text is signed
 * "Team CC panel", not Vartalap.
 * Length, channel and expiry are set on the widget (deployment/README.md);
 * its shortest expiry is 15 minutes, so our 10 minute session ends first.
 */
class Msg91SmsSender extends GatewayCodeSmsSender {
  #client;

  constructor(context) {
    const { msg91Url, msg91AuthKey, msg91WidgetId, msg91Countries } = context.options;
    if (!msg91AuthKey || !msg91WidgetId) {
      throw new Error('msg91 needs MSG91_AUTH_KEY and MSG91_WIDGET_ID');
    }
    super(context, { name: 'msg91', countries: msg91Countries });
    this.#client = new OtpWidgetClient({ baseUrl: msg91Url, authKey: msg91AuthKey, widgetId: msg91WidgetId });
  }

  async sendCode({ countryCode, mobileNumber }) {
    return this.#client.sendOtp(`${countryCode}${mobileNumber}`);
  }

  async checkCode(ref, code) {
    const { verified, code: refusal, reason } = await this.#client.verifyOtp({ reqId: ref, otp: code });
    if (verified) return true;
    switch (refusal) {
      case RESPONSE.INVALID_OTP:
        return false;
      case RESPONSE.ALREADY_VERIFIED:
        throw new AuthError(410, 'SESSION_CONSUMED', 'This session was already verified');
      case RESPONSE.LIMIT_EXCEEDED:
        throw new AuthError(423, 'SESSION_LOCKED', 'Too many wrong codes, request a new code', {
          scope: 'session'
        });
      default:
        // a bad key or widget id is ours to fix, never the user's wrong code
        throw new Error(`refused: ${reason}`);
    }
  }
}

function addOptions(cmd) {
  return addCodeTextOptions(cmd, 'msg91')
    .option('--msg91-url <url>', 'MSG91 API base url', 'https://api.msg91.com')
    .addOption(new Option('--msg91-auth-key <key>', 'MSG91 auth key').env('MSG91_AUTH_KEY'))
    .addOption(new Option('--msg91-widget-id <id>', 'MSG91 OTP widget id').env('MSG91_WIDGET_ID'))
    .addOption(new Option('--msg91-countries <codes>', 'calling codes it texts, comma separated')
      .env('MSG91_COUNTRIES')
      .default('91'));
}

module.exports = {
  code: 'msg91',
  addOptions,
  Implementation: Msg91SmsSender
};
