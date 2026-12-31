const test = require('node:test');
const assert = require('node:assert');
const { ConnectionStateEvent } = require('../libs/event-args');
const { IEventStore, initializeEventStore } = require('../libs/event-store');
const { MemoryEventBus } = require('../libs/event-store/memory');
const { initDefaultOptions } = require('../libs/service-base');
const { initOptions, clientOptions, consumerOptions } = require('@vendor/kafka');

const { describe, it } = test;

/** A handler that records what it got and takes `delayMs` to do it. */
function recorder(log, name, delayMs = 0) {
  return async (event, args) => {
    if (delayMs) await new Promise((resolve) => { setTimeout(resolve, delayMs); });
    log.push(`${name}:${event}:${args}`);
  };
}

const noError = () => { };

describe('the in-process event bus', () => {
  it('delivers a topic to every subscriber and to no other topic', async () => {
    const bus = new MemoryEventBus();
    const log = [];
    bus.subscribe('new-message', recorder(log, 'delivery'));
    bus.subscribe('new-message', recorder(log, 'audit'));
    bus.subscribe('offline-message', recorder(log, 'notification'));

    await bus.publish('new-message', 'one', 'key', noError);
    await bus.publish('offline-message', 'two', 'key', noError);

    assert.deepEqual(log.sort(), [
      'audit:new-message:one',
      'delivery:new-message:one',
      'notification:offline-message:two'
    ]);
  });

  it('never runs a handler synchronously inside publish', () => {
    const bus = new MemoryEventBus();
    let ran = false;
    bus.subscribe('topic', async () => { ran = true; });
    bus.publish('topic', 'payload', 'key', noError);
    assert.equal(ran, false, 'the handler ran on the publisher stack');
  });

  it('keeps the publish order of a topic even when a handler is slow', async () => {
    const bus = new MemoryEventBus();
    const log = [];
    // the first event takes the longest: without the per topic chain it would
    // finish last
    bus.subscribe('topic', async (_event, args) => {
      await new Promise((resolve) => { setTimeout(resolve, 15 - args * 5); });
      log.push(args);
    });

    bus.publish('topic', 1, 'key', noError);
    bus.publish('topic', 2, 'key', noError);
    await bus.publish('topic', 3, 'key', noError);

    assert.deepEqual(log, [1, 2, 3]);
  });

  it('isolates a throwing handler from its peers and from the next event', async () => {
    const bus = new MemoryEventBus();
    const log = [];
    const errors = [];
    bus.subscribe('topic', async () => { throw new Error('handler blew up'); });
    bus.subscribe('topic', recorder(log, 'peer'));

    await bus.publish('topic', 'one', 'key', (error) => errors.push(error.message));
    await bus.publish('topic', 'two', 'key', (error) => errors.push(error.message));

    assert.deepEqual(log, ['peer:topic:one', 'peer:topic:two']);
    assert.deepEqual(errors, ['handler blew up', 'handler blew up']);
  });

  it('stops delivering once a subscriber unsubscribes', async () => {
    const bus = new MemoryEventBus();
    const log = [];
    const unsubscribe = bus.subscribe('topic', recorder(log, 'consumer'));
    await bus.publish('topic', 'one', 'key', noError);
    unsubscribe();
    await bus.publish('topic', 'two', 'key', noError);
    assert.deepEqual(log, ['consumer:topic:one']);
  });
});

describe('--event-store', () => {
  it('loads the store it names, which reads its own flags', async (t) => {
    const { argv } = process;
    t.after(() => { process.argv = argv; });
    process.argv = ['node', 'x', '--port=1', '--kafka-client-id=gw-1', '--nats-server-list=n:4222'];
    const { options, eventStore } = await initializeEventStore({})({ options: { eventStore: 'kafka' } });
    assert.equal(eventStore.constructor.name, 'KafkaEventStore');
    assert.equal(options.kafkaClientId, 'gw-1');
    assert.equal(options.natsServerList, undefined);
  });

  it('tells a store when a service is listening', async () => {
    const store = new (class extends IEventStore { })();
    let listening = false;
    store.listening.then(() => { listening = true; });
    await new Promise(setImmediate);
    assert.equal(listening, false);
    const handler = async () => { };
    store.on = handler;
    await store.listening;
    assert.equal(store.on, handler);
  });

  it('refuses a name it does not know', async () => {
    await assert.rejects(initializeEventStore({})({ options: { eventStore: 'x' } }), /x is not a registered/);
  });
});

describe('the kafka flags', () => {
  const parse = (...flags) =>
    initOptions(initDefaultOptions()).parse(['node', 'x', '--kafka-broker-list=k:9092', ...flags]).opts();

  it('reads --kafka-max-bytes and --kafka-max-in-flight-requests', () => {
    const options = parse('--kafka-max-bytes=2048', '--kafka-max-in-flight-requests=4');
    assert.equal(consumerOptions(options).maxBytes, 2048);
    assert.equal(consumerOptions(options).maxInflights, 4);
    assert.equal(clientOptions(options).maxInflights, 4);
  });

  it('still accepts the old misspelt in-flight flag', () => {
    const options = parse('--kafka-max-in-flight-reqeusts=2');
    assert.equal(clientOptions(options).maxInflights, 2);
  });

  it('uses TLS and a login only when the security protocol asks for them', () => {
    const login = ['--kafka-sasl-username=u', '--kafka-sasl-password=p'];
    // compose passes the protocol empty for a plain connection
    const plain = clientOptions(parse('--kafka-security-protocol=', ...login));
    assert.deepEqual([plain.tls, plain.sasl], [undefined, undefined]);
    const secure = clientOptions(parse('--kafka-security-protocol=sasl_ssl', ...login));
    assert.deepEqual(secure.tls, {});
    assert.deepEqual(secure.sasl, { mechanism: 'PLAIN', username: 'u', password: 'p' });
  });

  it('leaves both at their defaults when unset', () => {
    const consumer = consumerOptions(parse());
    assert.equal(consumer.maxBytes, 10485760);
    assert.equal(consumer.maxInflights, undefined);
  });
});

test('a connection event keeps its state over the bus, CONNECTED (0) included', () => {
  ['connect', 'disconnect'].forEach((change) => {
    const { user, state, gateway } = ConnectionStateEvent.fromBinary(
      ConnectionStateEvent[change]('user-1', 'gw-1').toBinary()
    );
    assert.deepEqual({ user, state, gateway }, {
      user: 'user-1', state: `${change.toUpperCase()}ED`, gateway: 'gw-1'
    });
  });
});
