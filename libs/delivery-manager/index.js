/* eslint-disable max-classes-per-file -- the registry is the redis-shaped half of the manager */

// loaded on first use: one gateway in one process needs no Redis
// eslint-disable-next-line global-require
const connectRedis = (options) => new (require('ioredis').Redis)(options);

/**
 * TRIM_4_12_CONTRACT §7 — delivery is keyed per `(user_id, device_id)`. The
 * two halves of that key space:
 *   `route:<user_id>:<device_id>` -> the gateway holding that socket, deleted
 *      when the socket closes;
 *   `devices:<user_id>` -> the set of device_ids that have ever connected, so
 *      fanout can expand a member into subjects. Kept for the accesskey's
 *      lifetime, because an offline device still has a queue.
 */
const routeKey = (subject) => `route:${subject}`;
const deviceSetKey = (userId) => `devices:${userId}`;
const DEVICE_TTL_SEC = 30 * 24 * 60 * 60;

/**
 * Stands in for redis when the whole stack is one process (`--single-gateway`):
 * the (user, device) -> gateway routing table and nothing else. Every recipient
 * resolves to this process' own gateway, so `_send` hands them to
 * `messageHandler` directly and nothing is ever published.
 * ponytail: one gateway by definition. Drop the flag and give it a redis
 * endpoint the moment a second gateway exists.
 */
class LocalRegistry {
  #kv = new Map();

  #sets = new Map();

  async set(key, value) { this.#kv.set(key, String(value)); }

  async get(key) { return this.#kv.get(key) ?? null; }

  async del(key) { this.#kv.delete(key); }

  async mget(keys) { return keys.map((key) => this.#kv.get(key) ?? null); }

  async sadd(key, value) {
    if (!this.#sets.has(key)) this.#sets.set(key, new Set());
    this.#sets.get(key).add(value);
  }

  async smembers(key) { return [...(this.#sets.get(key) || [])]; }

  /* eslint-disable-next-line class-methods-use-this, no-empty-function */
  async expire() { }

  /* eslint-disable-next-line class-methods-use-this, no-empty-function */
  async publish() { }
}

class DeliveryManager {

  serverId;

  /** @type {import('ioredis').Redis} */
  _redis;

  /** @type {import('ioredis').Redis} */
  _subscriber;

  /** @type {number} */
  maxRetry;

  /** @type {(msg: import('../v3-envelope').EnvelopeEvent) => Promise<void> } */
  offlineMessageHandler;

  /** @type {(msg: import('../v3-envelope').EnvelopeEvent) => Promise<string[]> } */
  messageHandler;

  /**
   * Optional durable device directory, user_ids -> their devices' rows.
   * @type {(userIds: string[]) => Promise<{user_id: string, deviceId: string}[]>}
   */
  deviceDirectory;

  /**
   * Codec for the pubsub payload. The v3 sync wire sets this to
   * `EnvelopeEvent` (libs/v3-envelope.js).
   * @type {{ fromBinary: (payload: Buffer) => import('../v3-envelope').EnvelopeEvent }}
   */
  eventArg;


  async _onMessage(msg, retry = 0) {
    if (!this.messageHandler) {
      return
    }
    const recipients = this.messageHandler(msg);
    if (recipients?.length) {
      this._send(msg, recipients, retry + 1, true)
    }
  }

  async _handleOfflineMessage(msg) {
    if (!this.offlineMessageHandler) {
      return;
    }
    await this.offlineMessageHandler(msg);
  }

  async _handleAlivePing() {
    await this._redis.set(`gateway:${this.serverId}:health`, 1, 'EX', 2)
  }

  constructor(options) {
    this.singleGateway = !!options.singleGateway;
    this._redis = options.redis
      || (this.singleGateway ? new LocalRegistry() : connectRedis(options.redisEndpoint));
    this.serverId = options.serverId;
    this.maxRetry = options.maxRetry || 3;
    if (options.eventArg) this.eventArg = options.eventArg;
  }

  async startConsumer(redis = null) {
    // one process, one gateway: `_send` never leaves this manager, so there is
    // no pubsub to subscribe to and no health key for anyone to read.
    if (this.singleGateway) return;
    this._subscriber = redis  || connectRedis(this._redis.options);
    this._subscriber.on('pmessageBuffer', async (pattern, key, value) => {
      const msg = this.eventArg.fromBinary(value);
      const [, retryStr] = key.toString().split('|');
      const retry = Number(retryStr);
      await this._onMessage(msg, retry);
    });
    await this._subscriber.psubscribe(`msg:${this.serverId}:*`)

    setInterval(this._handleAlivePing.bind(this), 700);
  }

  /**
   * Bind one device's socket to this gateway, and remember the device so a
   * later fanout can queue for it while it is offline.
   * @param {string} userId
   * @param {string} deviceId
   */
  async userJoin(userId, deviceId) {
    await this.knownDevice(userId, deviceId);
    await this._redis.set(routeKey(`${userId}:${deviceId}`), this.serverId);
  }

  /** Remember a device, so fanout queues for it while it is offline. */
  async knownDevice(userId, deviceId) {
    await this._redis.sadd(deviceSetKey(userId), deviceId);
    await this._redis.expire(deviceSetKey(userId), DEVICE_TTL_SEC);
  }

  /** Unbind one device's socket. The device itself stays known. */
  async userLeft(userId, deviceId) {
    await this._redis.del(routeKey(`${userId}:${deviceId}`));
  }

  /**
   * Expand member user_ids into `user_id:device_id` delivery subjects.
   * With a `deviceDirectory` (profile-ms's session rows: in process in the
   * monolith, `--profile-ms-endpoint` in message-delivery) a device counts
   * from sign-in and survives a restart. Without one, from the registry,
   * which knows a device from its first socket: a message sent between a
   * login and that socket is dropped instead of queued.
   * @param {string[]} userIds
   * @returns {Promise<string[]>}
   */
  async subjects(userIds) {
    if (this.deviceDirectory) {
      const rows = await this.deviceDirectory(userIds);
      return rows.map(({ user_id: userId, deviceId }) => `${userId}:${deviceId}`);
    }
    const devices = await Promise.all(
      userIds.map((userId) => this._redis.smembers(deviceSetKey(userId)))
    );
    return userIds.flatMap((userId, index) =>
      devices[index].map((deviceId) => `${userId}:${deviceId}`));
  }

  async _send(message, recipients, retry = 0, ignoreSelf = false) {
    if (retry > this.maxRetry) {
      const msg = message.clone();
      msg.setRecipients(recipients);
      this._handleOfflineMessage(msg)
      return;
    }
    const servers = await this._redis.mget(recipients.map(routeKey))
    const recipientGroups = servers.reduce((acc, value, idx) => {
      value = value || 'offline';
      if (!acc.has(value)) {
        acc.set(value, [])
      }
      acc.get(value).push(recipients[idx])
      return acc;
    }, new Map())
    await this._handleOfflineRecipientGroup(recipientGroups, message);
    await this._handleSelfRecipientGroup(recipientGroups, message, ignoreSelf);
    await this._sendToRecipientGroup(recipientGroups, message, retry);
  }

  async _handleOfflineRecipientGroup(recipientGroups, message) {
    if (recipientGroups.has('offline')) {
      const offlineRecipients = recipientGroups.get('offline');
      const msg = message.clone();
      msg.setRecipients(offlineRecipients);
      await this._handleOfflineMessage(msg);
      recipientGroups.delete('offline');
    }
  }

  async _handleSelfRecipientGroup(recipientGroups, message, ignoreSelf) {
    if (recipientGroups.has(this.serverId)) {
      const rcpts = recipientGroups.get(this.serverId);
      if (rcpts.length) {
        const msg = message.clone();
        msg.setRecipients(rcpts);
        if (ignoreSelf) {
          await this._handleOfflineMessage(msg);
        } else {
          await this._onMessage(msg);
        }
      }
      recipientGroups.delete(this.serverId);
    }
  }

  async _sendToRecipientGroup(recipientGroups, message, retry) {
    recipientGroups.forEach(async (rcpts, server) => {
      const msg = message.clone();
      msg.setRecipients(rcpts);
      const isAlive = await this._redis.get(`gateway:${server}:health`)
      if (!isAlive) {
        await this._handleOfflineMessage(msg);
        return
      }
      await this._redis.publish(`msg:${server}:${retry}`, msg.toBinary())
        .catch(async () => {
          await this._handleOfflineMessage(msg);
        });
    })
  }

  /**
   * 
   * @param {import('../v3-envelope').EnvelopeEvent} message 
   */
  async dispatch(message) {
    await this._send(message, message.recipients)
  }
}

function addOptions(cmd) {
  cmd = cmd
    .option(
      '--max-delivery-attempt <max-delivery-attempt>',
      'Max retry attempt to deliver a message',
      (value) => Number(value),
      3
    )
    .option(
      '--redis-endpoint <redis-endpoint>',
      'Redis endpoint to connet with in case of redis cache',
      '127.0.0.1:6379'
    )
    .option(
      '--single-gateway',
      'One gateway in this process: deliver in process instead of over redis pubsub',
      false
    )
  return cmd;
}

/**
 * Initialize Delivery manager 
 * @param {{consumer: boolean}} option 
 * @returns 
 */
function init(context) {
  const { redisEndpoint, gatewayName, maxDeliveryAttempt, singleGateway } = context.options
  const options = {
    redisEndpoint,
    serverId: gatewayName,
    maxRetry: maxDeliveryAttempt,
    singleGateway,
  };
  context.deliveryManager = new DeliveryManager(options);
  return context;
}

module.exports = {
  DeliveryManager,
  addOptions,
  init
}
