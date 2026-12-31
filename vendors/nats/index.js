const nats = require('@nats-io/transport-node');
const {
  jetstream, jetstreamManager, AckPolicy, JetStreamApiCodes
} = require('@nats-io/jetstream');
const { IEventStore } = require('../../libs/event-store/iEventStore');

/** @typedef {import('../../libs/event-store/iEventArg').IEventArg} IEventArg */

function parseAuthOptions(options) {
  const authOptions = {}
  switch (options.natsAuthType) {
    case 'pass':
      authOptions.user = options.natsAuthUser;
      authOptions.pass = options.natsAuthPass;
      break;
    case 'token':
      authOptions.token = options.natsAuthToken;
      break;
    case 'nkey':
      {
        const seed = new TextEncoder().encode(options.natsAuthNkey);
        authOptions.authenticator = nats.nkeyAuthenticator(seed);
      }
      break
    case 'jwt':
      {
        const creds = new TextEncoder().encode(`
-----BEGIN NATS USER JWT-----
${options.natsAuthJwt}
------END NATS USER JWT------
************************* IMPORTANT *************************
NKEY Seed printed below can be used sign and prove identity.
NKEYs are sensitive and should be treated as secrets.
-----BEGIN USER NKEY SEED-----
${options.natsAuthNkey}
------END USER NKEY SEED------
`
        );
        authOptions.authenticator = nats.credsAuthenticator(creds);
      }
      break;
    default:
      break;
  }
  return authOptions;
}

function parseNatsOptions(options) {
  const servers = options.natsServerList.split(',')
  const authOptions = parseAuthOptions(options)
  return {
    servers,
    ...authOptions
  };
}

/** JetStream as the event bus: one stream per topic, a message's subject is `<topic>.<key>`. */
class NatsEventStore extends IEventStore {
  /** @type {import('../../libs/logger').Logger} */
  #logger;

  #options = {};

  /** @type {nats.NatsConnection} */
  #nc;

  /** @type {import('@nats-io/jetstream').JetStreamClient} */
  #js;

  /** @type {import('@nats-io/jetstream').ConsumerMessages[]} */
  #consuming = [];

  /** @type { string[] } */
  #topics

  constructor(context) {
    super();
    this.#options = context.options;
    this.#logger = context.log;
    this.#topics = context.listenerEvents;
  }

  /**
   * The group's durable consumer on a topic's stream, made on first use. One
   * that is already there is taken as it is, so a group keeps its place.
   */
  async #consumer(topic) {
    const group = this.#options.natsConsumerGroup;
    const jsm = await jetstreamManager(this.#nc);
    const stream = await jsm.streams.find(`${topic}.>`);
    try {
      await jsm.consumers.info(stream, group);
    } catch (error) {
      if (error.code !== JetStreamApiCodes.ConsumerNotFound) throw error;
      await jsm.consumers.add(stream, {
        durable_name: group,
        ack_policy: AckPolicy.Explicit,
        filter_subject: `${topic}.>`
      });
    }
    return this.#js.consumers.get(stream, group);
  }

  async #consume(topic, decodeMessageCb) {
    const consumer = await this.#consumer(topic);
    this.#read(consumer, decodeMessageCb).catch((error) => {
      this.#logger.error(`Stopped consuming ${topic}: ${error}`, { error });
    });
  }

  async #read(consumer, decodeMessageCb) {
    await this.listening;
    // one at a time, so a topic's events are handled in order
    const messages = await consumer.consume({ max_messages: 1 });
    this.#consuming.push(messages);
    // eslint-disable-next-line no-restricted-syntax
    for await (const msg of messages) await this.#eachMessage(msg, decodeMessageCb);
  }

  async #eachMessage(msg, decodeMessageCb) {
    const [topic, key] = msg.subject.split('.', 2);
    const logInfo = { topic, offset: msg.seq, key };
    try {
      this.#logger.info(`new data received`, logInfo);
      await this.on(topic, decodeMessageCb(topic).fromBinary(msg.data), key);
      this.#logger.info('message consumed', logInfo);
      msg.ack();
    } catch (e) {
      this.#logger.error(`Error while processing message`, { err: e });
      // one more try, then it is dropped
      if (msg.redelivered) msg.term();
      else msg.nak();
    }
  }

  /**
   * Initialize Nats event store
   * @param {import('../../libs/event-store/iEventStore').InitOptions} options
   */
  async init(options) {
    this.#logger.info('connecting nats server');
    this.#nc = await nats.connect(parseNatsOptions(this.#options));
    this.#js = jetstream(this.#nc);
    if (options.consumer) {
      await Promise.all(this.#topics.map((topic) => this.#consume(topic, options.decodeMessageCb)));
      this.#logger.info('Consumer subscribe sucessfully.');
    }
  }

  /**
   * Emit an new event to event store
   * @param {string} event Name of the event
   * @param {IEventArg} args Event arguments
   * @param {string} key
   */
  async emit(event, args, key) {
    try {
      const { stream, seq, duplicate } = await this.#js.publish(`${event}.${key}`, args.toBinary());
      this.#logger.info(`Sucessfully produced message`, {
        event, stream, offset: seq, duplicate, key
      });
    } catch (error) {
      this.#logger.error(`Error while producing message`, { error });
      throw error;
    }
  }

  async dispose() {
    await super.dispose();
    await Promise.all(this.#consuming.map((messages) => messages.close()));
    if (this.#nc) await this.#nc.drain();
  }
}

/**
 * Add Nats server options
 * @param {import('commander').Command} cmd
 */
function initOptions(cmd) {
  return cmd
    .option('--nats-server-list <server-list>', 'List of nats server endpoints')
    .option('--nats-auth-type <auth-type>', 'Nats client auth options <pass,token,nkey,jwt>')
    .option('--nats-auth-user <auth-user>', 'Nats client username for pass authentication')
    .option('--nats-auth-pass <auth-pass>', 'Nats client password for pass authentication')
    .option('--nats-auth-token <auth-token>', 'Nats client authentication token for token authentication')
    .option('--nats-auth-nkey <auth-nkey>', 'Nats client secret nkey for nkey/jwt authentication')
    .option('--nats-auth-jwt <auth-jwt>', 'Nats client user jwt token for jwt authentication')
    .option('--nats-consumer-group <consumer-group>', 'Nats consumer group name for durable consumer');
}

async function initialize(context, options) {
  const store = new NatsEventStore(context);
  await store.init(options);
  return store;
}

module.exports = {
  code: 'nats',
  initOptions,
  initialize
}
