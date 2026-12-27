const { MongoClient } = require('mongodb');
const { DeliveryManager } = require('../../../libs/delivery-manager');
const { UndeliveredQueue, COLLECTION } = require('../../../libs/delivery-manager/undelivered-queue');
const { PgUndeliveredQueue } = require('../../../libs/delivery-manager/pg-undelivered-queue');
const { EnvelopeEvent, uuidText, uuidBytes } = require('../../../libs/v3-envelope');
const { DEVICE_1 } = require('../../connection-gateway/test/helper');
const { MessageDeliveryWorker } = require('../message-delivery-worker');
const { initPgPool } = require('../../../libs/pg-utils');
const {
  TEST_DB,
  mongoUrlFor,
  pgUrlFor,
  freshPgDatabase,
  dropPgDatabase
} = require('../../../test/helpers/db');

const OFFLINE_TOPIC = 'offline-message';

/**
 * One mongo client or pg pool per database for the whole file (a database per
 * test file: files run side by side); `closeQueues` in an `after` drops them.
 */
const clients = new Map();

/**
 * An empty undelivered queue on the real mongo or postgres (`TEST_DB`) from
 * `deployment/docker-compose.infra.yml`.
 * @param {string} dbName unique per test file
 */
async function emptyQueue(dbName) {
  if (TEST_DB === 'pg') {
    if (!clients.has(dbName)) {
      await freshPgDatabase(dbName);
      // `initPgPool`'s pool ends once however often it is ended, like the service's
      clients.set(dbName, initPgPool({ options: { pgUrl: pgUrlFor(dbName) } }));
    }
    const pool = clients.get(dbName);
    const queue = new PgUndeliveredQueue({ pool });
    await queue.init();
    await pool.query('TRUNCATE undelivered');
    return queue;
  }
  if (!clients.has(dbName)) {
    clients.set(dbName, new MongoClient(mongoUrlFor(dbName), { auth: null }));
  }
  const client = clients.get(dbName);
  await client.db().collection(COLLECTION).deleteMany({});
  const queue = new UndeliveredQueue({ client });
  await queue.createIndexes();
  return queue;
}

/** The queue in `dbName` on a connection of its own, as after a restart. */
function reopenQueue(dbName) {
  return TEST_DB === 'pg'
    ? new PgUndeliveredQueue({ pool: initPgPool({ options: { pgUrl: pgUrlFor(dbName) } }) })
    : new UndeliveredQueue({ client: new MongoClient(mongoUrlFor(dbName), { auth: null }) });
}

async function closeQueues() {
  await Promise.all([...clients].map(async ([dbName, client]) => {
    if (TEST_DB === 'pg') {
      await client.end();
      await dropPgDatabase(dbName);
      return;
    }
    await client.db().dropDatabase();
    await client.close();
  }));
  clients.clear();
}

/**
 * A readable name (at most 16 bytes) as a UUID, its bytes zero padded, so a
 * test can still say 'op-1' and 'channel-1' (decision 218: ids are UUIDs).
 * Names sort as their UUIDs do.
 */
const idOf = (name) => uuidText(Buffer.concat([Buffer.from(name), Buffer.alloc(16 - Buffer.byteLength(name))]));
const nameOf = (uuid) => uuidBytes(uuid).toString().replace(/\0+$/, '');

/** Just enough ioredis for DeliveryManager's routing table and pubsub. */
class FakeRedis {
  _kv = new Map();

  _sets = new Map();

  published = [];

  async mget(keys) { return keys.map((key) => this._kv.get(key) ?? null); }

  async get(key) { return this._kv.get(key) ?? null; }

  async set(key, value) { this._kv.set(key, String(value)); }

  async del(key) { this._kv.delete(key); }

  async sadd(key, value) {
    if (!this._sets.has(key)) this._sets.set(key, new Set());
    this._sets.get(key).add(value);
  }

  async smembers(key) { return [...(this._sets.get(key) || [])]; }

  /* eslint-disable-next-line class-methods-use-this, no-empty-function */
  async expire() { }

  async publish(channel, payload) { this.published.push({ channel, payload }); }
}

/**
 * A server-stamped fanout envelope. `recipients` non-empty marks it
 * server-authored (§10.2), which must bypass the membership lookup.
 */
function envelopeEvent({
  opId = 'op-1',
  channelId = 'channel-1',
  senderUserId = '00000000a',
  senderDevice = DEVICE_1,
  ephemeral = false,
  flags = 0,
  peer = '',
  payload = Buffer.from('chat'),
  recipients = [],
  // now: an envelope stamped long ago has expired (§10.6)
  serverTimestampMs = Date.now()
} = {}) {
  return EnvelopeEvent.of(
    {
      opId: idOf(opId),
      channelId: idOf(channelId),
      peer,
      payload,
      ephemeral,
      flags,
      senderUserId,
      serverTimestampMs
    },
    recipients,
    senderDevice
  );
}

const DB = 'message-delivery-test';

/**
 * Wire up the real worker over a fake redis, a stub event store, a stub
 * channel-ms and an empty queue. `members` maps channel name -> user_ids.
 */
async function startWorker({ members = new Map() } = {}) {
  const redis = new FakeRedis();
  const emitted = [];
  const context = {
    options: { messageMaxRetries: 3 },
    log: { info() { }, error() { } },
    statsClient: { increment() { }, decrement() { }, gauge() { }, timing() { } },
    events: { 'new-message': 'new-message', 'offline-event': OFFLINE_TOPIC },
    eventStore: {
      emit: async (topic, args, key) => { emitted.push({ topic, args, key }); },
      dispose: async () => { }
    },
    channelServiceClient: {
      // keyed by the channel's name, as the tests write it
      members: async (channelId) => new Set(members.get(nameOf(channelId)) || [])
    },
    deliveryManager: new DeliveryManager({ redis, serverId: 'message-delivery', maxRetry: 3 }),
    undeliveredQueue: await emptyQueue(DB)
  };
  const worker = new MessageDeliveryWorker(context);
  worker.init();
  const manager = context.deliveryManager;
  return {
    worker,
    redis,
    emitted,
    queue: context.undeliveredQueue,
    /** Park a device on a live gateway so delivery-manager routes to it. */
    async online(userId, deviceId = DEVICE_1, gateway = 'gateway-1') {
      await manager.userJoin(userId, deviceId);
      await redis.set(`route:${userId}:${deviceId}`, gateway);
      await redis.set(`gateway:${gateway}:health`, 1);
    },
    /** A device the registry knows but whose socket is closed. */
    async offline(userId, deviceId = DEVICE_1) {
      await manager.userJoin(userId, deviceId);
      await manager.userLeft(userId, deviceId);
    },
    wakeEvents() { return emitted.filter((e) => e.topic === OFFLINE_TOPIC); }
  };
}

/** delivery-manager publishes from an un-awaited forEach; let it land. */
const settle = () => new Promise(setImmediate);

/** Run `fn` over `items` strictly one at a time — arrival order is under test. */
const eachSeries = (items, fn) => items.reduce(
  (previous, item) => previous.then(() => fn(item)),
  Promise.resolve()
);

module.exports = {
  idOf,
  nameOf,
  envelopeEvent,
  startWorker,
  settle,
  eachSeries,
  DB,
  mongoUrlFor,
  emptyQueue,
  reopenQueue,
  closeQueues
};
