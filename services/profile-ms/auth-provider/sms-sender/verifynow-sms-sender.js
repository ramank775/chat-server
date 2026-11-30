const crypto = require('crypto');
const fs = require('fs/promises');
const { Option } = require('commander');
const { VerifyNowClient, RESPONSE } = require('@vendor/message-central');
const { ISmsSender, SmsGatewayError, SmsGatewayUnavailableError } = require('./sms-sender');
const { Implementation: TelegramSmsSender } = require('./telegram-sms-sender');
const { AuthError } = require('../auth-provider');
const { hashSecret, verifySecret } = require('../../../../helper');

// decision 280: the reference of a code we made and sent to Telegram
const TELEGRAM_REF = 'telegram:';
// decision 282: the reference of a number's fixed code (never texted)
const FIXED_REF = 'fixed:';

/**
 * Decision 280: a number no one can own. Play's pre-launch robots type
 * 9876543210 into the sign-in screen of every test build, and each code they
 * asked for was a paid SMS to a stranger or to nobody. Indian mobile numbers
 * start with 6 to 9 (TRAI); same digit runs and straight sequences are
 * placeholders everywhere.
 * @param {string} phone E.164
 */
function isPlaceholder(phone) {
  if (phone.startsWith('+91') && !/^[6-9]/.test(phone.slice(3))) return true;
  const last10 = phone.slice(-10);
  return /^(\d)\1{9}$/.test(last10) || '01234567890'.includes(last10) || '98765432109'.includes(last10);
}

/**
 * The numbers listed in the operator's file: one per line, E.164 or 10 Indian
 * digits, optionally followed by a 6 digit fixed code (decision 282); `#`
 * starts a comment.
 * @param {string} text
 * @returns {Map<string, string | null>} number -> fixed code, or null for Telegram
 */
function parsePlaceholderFile(text) {
  const numbers = new Map();
  text.split('\n').forEach((line) => {
    const [raw, code] = line.replace(/#.*/, '').trim().split(/\s+/);
    if (!raw) return;
    const number = raw.replace(/-/g, '');
    numbers.set(/^\d{10}$/.test(number) ? `+91${number}` : number, /^\d{6}$/.test(code || '') ? code : null);
  });
  return numbers;
}

/**
 * Launch sender (decision 268): Message Central VerifyNow texts from its
 * approved sender (UTOMOB in India) with no DLT registration of ours. It makes
 * and checks the code, so the provider keeps its verificationId instead of a
 * hash; our sessions, SMS budgets, attempt limit and lockout still apply.
 */
class VerifyNowSmsSender extends ISmsSender {
  ownsCode = true;

  // ponytail: VerifyNow's send reply says `timeout: 60`, taken as its resend
  // window; read it from the reply if the first live test says otherwise.
  resendAfterSec = 60;

  #client;

  #countries;

  #log;

  /** @type {TelegramSmsSender | null} */
  #telegram;

  #placeholderFile;

  constructor(context) {
    super();
    const {
      verifynowUrl, verifynowCustomerId, verifynowPassword, verifynowEmail, verifynowCountries,
      telegramBotToken, telegramChatId, placeholderNumbersFile
    } = context.options;
    if (!verifynowCustomerId || !verifynowPassword) {
      throw new Error('verifynow needs VERIFYNOW_CUSTOMER_ID and VERIFYNOW_PASSWORD');
    }
    // calling codes are prefix-free, so at most one matches a number
    this.#countries = verifynowCountries.split(',').map((c) => c.trim()).filter(Boolean);
    this.#log = context.log;
    // decision 280: placeholder numbers' codes go to the operator's Telegram chat, free
    this.#telegram = telegramBotToken && telegramChatId ? new TelegramSmsSender(context) : null;
    this.#placeholderFile = placeholderNumbersFile || null;
    this.#client = new VerifyNowClient({
      baseUrl: verifynowUrl,
      customerId: verifynowCustomerId,
      password: verifynowPassword,
      email: verifynowEmail
    });
  }

  /**
   * Text a new code.
   * @param {{phone: string}} args E.164
   * @returns {Promise<string>} the reference check() takes
   */
  /**
   * Decision 280/282: the operator's file (a fixed code wins), then the
   * built-in rules.
   * ponytail: the file is read on every send so an edit applies at once; it is
   * a few lines. Cache it on its mtime if it ever grows.
   * @param {string} phone
   * @returns {Promise<{placeholder: boolean, code: string | null}>}
   */
  async #lookup(phone) {
    let listed = new Map();
    if (this.#placeholderFile) {
      try {
        listed = parsePlaceholderFile(await fs.readFile(this.#placeholderFile, 'utf8'));
      } catch (error) {
        if (error.code !== 'ENOENT') this.#log.warn(`Placeholder numbers file unreadable: ${error.message}`);
      }
    }
    return { placeholder: listed.has(phone) || isPlaceholder(phone), code: listed.get(phone) || null };
  }

  async isFixedCode(phone) {
    return (await this.#lookup(phone)).code !== null;
  }

  async start({ phone }) {
    const { placeholder, code: fixed } = await this.#lookup(phone);
    if (fixed) {
      // decision 282: an app reviewer's number; nothing is sent anywhere
      return `${FIXED_REF}${await hashSecret(fixed)}`;
    }
    if (placeholder) {
      if (!this.#telegram) throw new SmsGatewayError('No SMS to a placeholder number');
      const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
      await this.#telegram.send({ phone, code });
      this.#log.info('Placeholder number: its code went to Telegram, not by SMS');
      return `${TELEGRAM_REF}${await hashSecret(code)}`;
    }
    const digits = phone.slice(1);
    const countryCode = this.#countries.find((c) => digits.startsWith(c));
    if (!countryCode) {
      // VERIFYNOW_COUNTRIES keeps costly routes (and SMS pumping) out
      throw new SmsGatewayError('No SMS route to this country yet');
    }
    try {
      const { verificationId } = await this.#client.sendOtp({
        countryCode,
        mobileNumber: digits.slice(countryCode.length),
        otpLength: 6
      });
      return verificationId;
    } catch (error) {
      this.#log.error(`verifynow send failed: ${error.message}`);
      if (error.transient) throw new SmsGatewayUnavailableError('SMS gateway unreachable');
      throw new SmsGatewayError('SMS gateway refused the send');
    }
  }

  /**
   * @param {string} ref from start()
   * @param {string} code what the user typed
   * @returns {Promise<boolean>} false = wrong code (counts as an attempt)
   */
  async check(ref, code) {
    if (ref.startsWith(TELEGRAM_REF)) return verifySecret(code, ref.slice(TELEGRAM_REF.length));
    if (ref.startsWith(FIXED_REF)) return verifySecret(code, ref.slice(FIXED_REF.length));
    let result;
    try {
      result = await this.#client.validateOtp({ verificationId: ref, code });
    } catch (error) {
      this.#log.error(`verifynow validate failed: ${error.message}`);
      throw new AuthError(503, 'SMS_GATEWAY_UNAVAILABLE', 'Could not check the code, try again');
    }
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
        this.#log.error(`verifynow validate answered ${result}`);
        throw new AuthError(503, 'SMS_GATEWAY_UNAVAILABLE', 'Could not check the code, try again');
    }
  }
}

function addOptions(cmd) {
  return cmd
    .option('--verifynow-url <url>', 'VerifyNow API base url', 'https://cpaas.messagecentral.com')
    .addOption(new Option('--verifynow-customer-id <id>', 'Message Central customer id')
      .env('VERIFYNOW_CUSTOMER_ID'))
    .addOption(new Option('--verifynow-password <password>', 'Message Central account password')
      .env('VERIFYNOW_PASSWORD'))
    .addOption(new Option('--verifynow-email <email>', 'Message Central account email')
      .env('VERIFYNOW_EMAIL'))
    .addOption(new Option('--verifynow-countries <codes>', 'calling codes it texts, comma separated')
      .env('VERIFYNOW_COUNTRIES')
      .default('91'))
    .addOption(new Option(
      '--placeholder-numbers-file <path>',
      'numbers whose codes go to Telegram, never by SMS, one per line (decision 280)'
    ).env('PLACEHOLDER_NUMBERS_FILE'));
}

module.exports = {
  code: 'verifynow',
  addOptions,
  isPlaceholder,
  parsePlaceholderFile,
  Implementation: VerifyNowSmsSender
};
