const crypto = require('crypto');
const fs = require('fs/promises');
const { Option } = require('commander');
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
 * @abstract
 * A paid gateway that makes and checks the code itself, so the auth provider
 * keeps the gateway's reference instead of a hash; our sessions, SMS budgets,
 * attempt limit and lockout still apply. Placeholder numbers, fixed codes and
 * other countries never reach the gateway.
 */
class GatewayCodeSmsSender extends ISmsSender {
  ownsCode = true;

  #name;

  #countries;

  #log;

  /** @type {TelegramSmsSender | null} */
  #telegram;

  #placeholderFile;

  /**
   * @param {object} context
   * @param {{name: string, countries: string}} gateway its name in the log, and
   *   the calling codes it texts, comma separated
   */
  constructor(context, { name, countries }) {
    super();
    const { telegramBotToken, telegramChatId, placeholderNumbersFile } = context.options;
    this.#name = name;
    const { [`${name}SmsFrom`]: from, [`${name}SmsText`]: text } = context.options;
    if (from && text) this.codeText = { from, text };
    // calling codes are prefix-free, so at most one matches a number
    this.#countries = countries.split(',').map((c) => c.trim()).filter(Boolean);
    this.#log = context.log;
    // decision 280: placeholder numbers' codes go to the operator's Telegram chat, free
    this.#telegram = telegramBotToken && telegramChatId ? new TelegramSmsSender(context) : null;
    this.#placeholderFile = placeholderNumbersFile || null;
  }

  /**
   * Have the gateway text a new code.
   * @param {{countryCode: string, mobileNumber: string}} _args digits only
   * @returns {Promise<string>} the reference checkCode() takes
   * @throws {Error & {transient?: boolean}} transient = network or gateway side
   */
  // eslint-disable-next-line no-unused-vars, class-methods-use-this
  async sendCode(_args) {
    throw new Error('Method not implemented');
  }

  /**
   * @param {string} _ref from sendCode()
   * @param {string} _code what the user typed
   * @returns {Promise<boolean>} false = wrong code (counts as an attempt)
   * @throws {AuthError} the code can no longer be used
   * @throws {Error} the check itself failed
   */
  // eslint-disable-next-line no-unused-vars, class-methods-use-this
  async checkCode(_ref, _code) {
    throw new Error('Method not implemented');
  }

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

  /**
   * Text a new code.
   * @param {{phone: string}} args E.164
   * @returns {Promise<string>} the reference check() takes
   */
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
      // the country list keeps costly routes (and SMS pumping) out
      throw new SmsGatewayError('No SMS route to this country yet');
    }
    try {
      return await this.sendCode({ countryCode, mobileNumber: digits.slice(countryCode.length) });
    } catch (error) {
      this.#log.error(`${this.#name} send failed: ${error.message}`);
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
    try {
      return await this.checkCode(ref, code);
    } catch (error) {
      if (error instanceof AuthError) throw error;
      this.#log.error(`${this.#name} check failed: ${error.message}`);
      throw new AuthError(503, 'SMS_GATEWAY_UNAVAILABLE', 'Could not check the code, try again');
    }
  }
}

function addOptions(cmd) {
  return cmd.addOption(new Option(
    '--placeholder-numbers-file <path>',
    'numbers whose codes go to Telegram, never by SMS, one per line (decision 280)'
  ).env('PLACEHOLDER_NUMBERS_FILE'));
}

/** A gateway's own text (decision 424): each one's `codeText`. */
function addCodeTextOptions(cmd, name) {
  const env = name.toUpperCase();
  return cmd
    .addOption(new Option(`--${name}-sms-from <sender>`, 'who its code text is from, as a phone shows it')
      .env(`${env}_SMS_FROM`))
    .addOption(new Option(`--${name}-sms-text <text>`, 'what its code text says, with dots for the code')
      .env(`${env}_SMS_TEXT`));
}

module.exports = {
  addOptions,
  addCodeTextOptions,
  isPlaceholder,
  parsePlaceholderFile,
  GatewayCodeSmsSender
};
