const fs = require('fs');
const { setTimeout: sleep } = require('timers/promises');
const {
  Consumer, Producer, ProduceAcks, compatibilityPartitioner,
  MessagesStreamModes, MessagesStreamFallbackModes
} = require('@platformatic/kafka');
const { IEventStore } = require('../../libs/event-store/iEventStore');

/** @typedef {import('../../libs/event-store/iEventArg').IEventArg} IEventArg */

/**
 * Add standard kafka options
 * @param {commander} cmd
 */
function addStandardKafkaOptions(cmd) {
  cmd
    .option('--kafka-broker-list <broker-list>', 'List of kafka brokers endpoints')
    .option('--kafka-client-id <client-id>')
    .option('--kafka-consumer-group <consumer-group-id>')
    .option(
      '--kafka-connection-timeout <connection-timeout>',
      'Time in milliseconds to wait for a sucessful connection',
      (c) => Number(c),
      3000
    )
    .option(
      '--kafka-request-timeout <request-timeout>',
      'Time in milliseconds to wait for a successful request',
      (c) => Number(c),
      30000
    )
    .option(
      '--kafka-max-retry-time <max-retry-time>',
      'Max wait time for a retry in milliseconds',
      (c) => Number(c),
      30000
    )
    .option(
      '--kafka-initial-retry-time <retry-time>',
      'Initial value used to calculate retry in milliseconds',
      (c) => Number(c),
      300
    )
    .option(
      '--kafka-max-retries <max-retries>',
      'Max number of retries per call',
      (c) => Number(c),
      5
    )
    .option(
      '--kafka-metadata-max-age <metadata-max-age>',
      'The period of time in milliseconds after which we force a refresh of metadata',
      (c) => Number(c),
      300000
    )
    .option(
      '--kafka-max-in-flight-requests <max-in-flight-requests>',
      'Max number of requests that may be in progress at any time (default no limit)',
      (c) => Number(c)
    )
    // the flag's old, misspelt name: still accepted, never read before
    .addOption(
      cmd.createOption('--kafka-max-in-flight-reqeusts <max-in-flight-requests>')
        .argParser((c) => Number(c))
        .hideHelp()
    )
    .option(
      '--kafka-session-timeout <session-timeout>',
      'Timeout in milliseconds used to detect failures.',
      (c) => Number(c),
      30000
    )
    .option(
      '--kafka-rebalance-timeout <rebalance-timeout>',
      'The maximum time that the coordinator will wait for each member to rejoin when rebalancing the group',
      (c) => Number(c),
      60000
    )
    .option(
      '--kafka-heartbeat-interval <heartbeat-interval>',
      'The expected time in milliseconds between heartbeats to the consumer coordinator.',
      (c) => Number(c),
      3000
    )
    .option(
      '--kafka-max-bytes-per-partition <max-bytes-per-partition>',
      'The maximum amount of data per-partition the server will return.',
      (c) => Number(c),
      1048576
    )
    .option(
      '--kafka-min-bytes <min-bytes>',
      'Minimum amount of data the server should return for a fetch request.',
      (c) => Number(c),
      1
    )
    .option(
      '--kafka-max-bytes <max-bytes>',
      'Maximum amount of bytes to accumulate in the response.',
      (c) => Number(c),
      10485760
    )
    .option(
      '--kafka-max-wait-time <max-wait-time>',
      'The maximum amount of time in milliseconds the server will block before answering the fetch request if there isn’t sufficient data to immediately satisfy the requirement given by minBytes',
      (c) => Number(c),
      5000
    );
  return cmd;
}

/**
 * Add kafka SSL options
 * @param {commander} cmd
 */
function addKafkaSSLOptions(cmd) {
  return cmd
    .option(
      '--kafka-security-protocol <protocol>',
      'Protocol used to communicate with brokers [plaintext|ssl|sasl_ssl] (default plaintext)',
      'plaintext'
    )
    .option(
      '--kafka-ssl-ca <ssl-ca-path>',
      "File or directory path to CA certificate(s) (PEM) for verifying the broker's key"
    )
    .option(
      '--kafka-ssl-certificate <ssl-path>',
      "Path to client's public key (PEM) used for authentication"
    )
    .option(
      '--kafka-ssl-key <ssl-path>',
      "Path to client's private key (PEM) used for authentication"
    )
    .option('--kafka-sasl-mechanisms <sasl-mechanisms>', 'SASL Mechanisms (default plan)', 'PLAIN')
    .option('--kafka-sasl-username <sasl-username>', 'Username to be used for SASL_SSL auth')
    .option('--kafka-sasl-password <sasl-password>', 'Password to be used for SASL_SSL auth');
}

/** The wait before retry `attempt` (from 1): doubles each time, up to the maximum. */
function retryDelay(options, attempt) {
  return Math.min(options.kafkaInitialRetryTime * 2 ** (attempt - 1), options.kafkaMaxRetryTime);
}

function tlsOptions(options) {
  if (!(options.kafkaSslCa && options.kafkaSslKey && options.kafkaSslCertificate)) return {};
  return {
    rejectUnauthorized: false,
    ca: [fs.readFileSync(options.kafkaSslCa, 'utf-8')],
    key: fs.readFileSync(options.kafkaSslKey, 'utf-8'),
    cert: fs.readFileSync(options.kafkaSslCertificate, 'utf-8')
  };
}

/** What the producer and the consumer share: brokers, retries, TLS and login. */
function clientOptions(options) {
  const client = {
    clientId: options.kafkaClientId,
    bootstrapBrokers: options.kafkaBrokerList.split(','),
    connectTimeout: options.kafkaConnectionTimeout,
    requestTimeout: options.kafkaRequestTimeout,
    retries: options.kafkaMaxRetries,
    retryDelay: (_client, _operation, attempt) => retryDelay(options, attempt),
    metadataMaxAge: options.kafkaMetadataMaxAge
  };
  const maxInflights = options.kafkaMaxInFlightRequests ?? options.kafkaMaxInFlightReqeusts;
  if (maxInflights) client.maxInflights = maxInflights;
  if (['ssl', 'sasl_ssl'].includes(options.kafkaSecurityProtocol)) client.tls = tlsOptions(options);
  if (options.kafkaSecurityProtocol === 'sasl_ssl') {
    client.sasl = {
      mechanism: options.kafkaSaslMechanisms.toUpperCase(),
      username: options.kafkaSaslUsername,
      password: options.kafkaSaslPassword
    };
  }
  return client;
}

function consumerOptions(options) {
  return {
    ...clientOptions(options),
    groupId: options.kafkaConsumerGroup,
    sessionTimeout: options.kafkaSessionTimeout,
    rebalanceTimeout: options.kafkaRebalanceTimeout,
    heartbeatInterval: options.kafkaHeartbeatInterval,
    maxBytesPerPartition: options.kafkaMaxBytesPerPartition,
    minBytes: options.kafkaMinBytes,
    maxBytes: options.kafkaMaxBytes,
    maxWaitTime: options.kafkaMaxWaitTime,
    // a broker that is away for a while does not end the stream or the membership
    recoverFetchErrors: true,
    groupLostRejoinDelay: options.kafkaMaxRetryTime
  };
}

/**
 * Add kafka broker options
 * @param {commander} cmd
 */
function initOptions(cmd) {
  cmd = addStandardKafkaOptions(cmd);
  cmd = addKafkaSSLOptions(cmd);
  return cmd;
}

class KafkaEventStore extends IEventStore {
  /** @type {import('../../libs/logger').Logger} */
  #logger;

  #options = {};

  /** @type {Producer} */
  #producer;

  /** @type {Consumer} */
  #consumer;

  /** @type {import('@platformatic/kafka').MessagesStream} */
  #stream;

  /** Settles when the consuming loop has ended */
  #consuming;

  #closing = new AbortController();

  /** @type { string[] } */
  #topics

  constructor(context) {
    super();
    this.#options = context.options;
    this.#logger = context.log;
    this.#topics = context.listenerEvents;
  }

  /** Without a listener, an error the client already recovers from would end the process. */
  async #connect(client, name) {
    client.on('error', (error) => this.#logger.error(`Kafka ${name} error: ${error}`, { error }));
    this.#logger.info(`connecting kafka ${name}`);
    await client.connectToBrokers();
    return client;
  }

  /**
   * Initialize kafka event store
   * @param {import('../../libs/event-store/iEventStore').InitOptions} options
   */
  async init(options) {
    if (options.producer) {
      this.#producer = await this.#connect(new Producer({
        ...clientOptions(this.#options),
        acks: ProduceAcks.LEADER,
        // the partition kafkajs and the Java client pick for a key
        partitioner: compatibilityPartitioner,
        orderedSends: true
      }), 'producer');
    }
    if (options.consumer) {
      this.#consumer = await this.#connect(new Consumer(consumerOptions(this.#options)), 'consumer');
      this.#consuming = this.#consume(options.decodeMessageCb);
    }
  }

  /**
   * Reads until `dispose`. An event is committed once it is handled, and a
   * partition's events are handled in order. One that keeps failing ends the
   * stream, and the next one starts over from it: nothing is skipped.
   */
  async #consume(decodeMessageCb) {
    await this.listening;
    const { signal } = this.#closing;
    while (!signal.aborted) {
      try {
        // eslint-disable-next-line no-await-in-loop
        this.#stream = await this.#consumer.consume({
          topics: this.#topics,
          autocommit: false,
          mode: MessagesStreamModes.COMMITTED,
          fallbackMode: MessagesStreamFallbackModes.LATEST
        });
        this.#logger.info(`Consuming ${this.#topics}`);
        // eslint-disable-next-line no-await-in-loop
        await this.#stream.process((message) => this.#handle(message, decodeMessageCb), {
          concurrency: this.#topics.length
        });
      } catch (error) {
        if (signal.aborted) return;
        this.#logger.error(`Stopped consuming, starting again: ${error}`, { error });
        // eslint-disable-next-line no-await-in-loop
        await sleep(this.#options.kafkaInitialRetryTime);
      }
    }
  }

  async #handle(message, decodeMessageCb, attempt = 1) {
    const { topic, partition, value } = message;
    const key = message.key ? message.key.toString() : null;
    const logInfo = { topic, partition, offset: String(message.offset), key };
    try {
      this.#logger.info(`new data received`, logInfo);
      await this.on(topic, decodeMessageCb(topic).fromBinary(value), key);
      this.#logger.info('message consumed', logInfo);
    } catch (error) {
      this.#logger.error(`Error while processing message`, { error, attempt, ...logInfo });
      if (attempt > this.#options.kafkaMaxRetries) throw error;
      await sleep(retryDelay(this.#options, attempt), undefined, { signal: this.#closing.signal });
      await this.#handle(message, decodeMessageCb, attempt + 1);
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
      const { offsets: [{ partition, offset }] } = await this.#producer.send({
        messages: [{ topic: event, key: Buffer.from(key), value: args.toBinary() }]
      });
      this.#logger.info(`Sucessfully produced message`, {
        event, partition, offset: String(offset), key
      });
    } catch (error) {
      this.#logger.error(`Error while producing message`, { error });
      throw error;
    }
  }

  async dispose() {
    await super.dispose();
    this.#closing.abort();
    if (this.#stream) {
      await this.#stream.close();
      await this.#consuming;
    }
    if (this.#consumer) await this.#consumer.close(true);
    if (this.#producer) await this.#producer.close();
  }
}

async function initialize(context, options) {
  const store = new KafkaEventStore(context);
  await store.init(options);
  return store;
}

module.exports = {
  code: 'kafka',
  initOptions,
  initialize,
  clientOptions,
  consumerOptions
};
