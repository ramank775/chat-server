const fs = require('fs');
const { Command, Option } = require('commander');
const { ISmsSender } = require('./sms-sender');
const { AuthError } = require('../auth-provider');
const verifynow = require('./verifynow-sms-sender');
const msg91 = require('./msg91-sms-sender');

/** The gateways a list may hold: those that make and check the code themselves. */
const KINDS = [verifynow, msg91];

const option = (name, key) => `${name}${key[0].toUpperCase()}${key.slice(1)}`;

/**
 * One entry of the file as the sender it describes. Every key but `id` and
 * `gateway` is that gateway's option (`widgetId` = `--msg91-widget-id`); what
 * an entry leaves out comes from the environment, such as a shared auth key.
 */
function gatewayOf(context, entry) {
  const { id, gateway, countries, sms, ...rest } = entry;
  const fail = (why) => { throw new Error(`SMS gateway ${id || JSON.stringify(entry)}: ${why}`); };
  if (!/^[a-z0-9-]+$/.test(id || '')) fail('"id" must be small letters, digits and dashes');
  const kind = KINDS.find((k) => k.code === gateway);
  if (!kind) fail(`"gateway" must be one of ${KINDS.map((k) => k.code).join(', ')}`);
  if (!Array.isArray(countries) || !countries.length || !countries.every((c) => /^[1-9]\d{0,3}$/.test(c))) {
    fail('"countries" must list calling codes, such as ["91"]');
  }
  if (sms !== undefined && !(typeof sms?.from === 'string' && typeof sms.text === 'string')) {
    fail('"sms" must have "from" and "text"');
  }
  const known = kind.addOptions(new Command()).options.map((o) => o.attributeName());
  const options = { ...context.options, [option(gateway, 'countries')]: countries.join(',') };
  Object.entries(rest).forEach(([key, value]) => {
    if (!known.includes(option(gateway, key))) fail(`${gateway} has no "${key}"`);
    options[option(gateway, key)] = value;
  });
  try {
    return { id, countries, sms, sender: new kind.Implementation({ ...context, options }) };
  } catch (error) {
    return fail(error.message);
  }
}

/**
 * Decision 424: several gateways, from a JSON file. Those that text a number's
 * country take turns; one that fails hands over to the next, and a resend goes
 * through another than the send did. The reference says which one made a code.
 */
class GatewaysSmsSender extends ISmsSender {
  ownsCode = true;

  #gateways;

  #log;

  #turn = 0;

  constructor(context) {
    super();
    const { smsGatewaysFile: file } = context.options;
    if (!file) throw new Error('gateways needs SMS_GATEWAYS_FILE');
    let entries;
    try {
      entries = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      throw new Error(`SMS gateways file ${file}: ${error.message}`);
    }
    if (!Array.isArray(entries) || !entries.length) throw new Error(`SMS gateways file ${file}: must be a list`);
    this.#gateways = entries.map((entry) => gatewayOf(context, entry));
    if (new Set(this.#gateways.map((g) => g.id)).size < entries.length) {
      throw new Error(`SMS gateways file ${file}: every "id" must be different`);
    }
    this.#log = context.log;
    this.resendAfterSec = Math.max(...this.#gateways.map((g) => g.sender.resendAfterSec || 0)) || undefined;
  }

  #of(ref) {
    return this.#gateways.find((g) => ref.startsWith(`${g.id}:`));
  }

  codeText(ref) {
    return this.#of(ref)?.sms;
  }

  // placeholder numbers and fixed codes are the same for every gateway
  async isFixedCode(phone) {
    return this.#gateways[0].sender.isFixedCode(phone);
  }

  async start({ phone, previous }) {
    const digits = phone.slice(1);
    const fit = this.#gateways.filter((g) => g.countries.some((c) => digits.startsWith(c)));
    // none: the first one says so, and still answers a placeholder number
    const inTurn = fit.length ? fit : [this.#gateways[0]];
    const last = previous ? inTurn.indexOf(this.#of(previous)) : -1;
    const first = last < 0 ? this.#turn : last + 1;
    if (last < 0) this.#turn += 1;
    let failed;
    for (let i = 0; i < inTurn.length; i += 1) {
      const { id, sender } = inTurn[(first + i) % inTurn.length];
      try {
        // one at a time: the next only if this one sent nothing
        // eslint-disable-next-line no-await-in-loop
        return `${id}:${await sender.start({ phone })}`;
      } catch (error) {
        failed = error;
        this.#log.warn(`SMS gateway ${id} did not send`);
      }
    }
    throw failed;
  }

  async check(ref, code) {
    const gateway = this.#of(ref);
    // taken out of the file since: the app asks for a new code
    if (!gateway) throw new AuthError(410, 'SESSION_EXPIRED', 'This session has expired');
    return gateway.sender.check(ref.slice(gateway.id.length + 1), code);
  }
}

function addOptions(cmd) {
  return cmd.addOption(new Option(
    '--sms-gateways-file <path>',
    'for --sms-sender=gateways: the gateways, their countries and ids, as JSON (decision 424)'
  ).env('SMS_GATEWAYS_FILE'));
}

module.exports = { code: 'gateways', addOptions, Implementation: GatewaysSmsSender };
