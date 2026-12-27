const eventStore = require('../../libs/event-store');
const {
  ServiceBase,
  initDefaultOptions,
  initDefaultResources,
  resolveEnvVariables
} = require('../../libs/service-base');
const ChannelServiceClient = require('../../libs/channel-service-client');
const { HttpClient } = require('../../libs/http-client');
const DeliveryManager = require('../../libs/delivery-manager');
const UndeliveredQueue = require('../../libs/delivery-manager/undelivered-queue');

const { expiryOf } = UndeliveredQueue;
const { EnvelopeEvent } = require('../../libs/v3-envelope');
const { TickTimes } = require('./tick-times');

const asMain = require.main === module;

const TICK_REPORT_MS = 60 * 60 * 1000;

const EVENT_TYPE = {
  NEW_MESSAGE_EVENT: 'new-message',
  OFFLINE_EVENT: 'offline-event',
};

async function prepareEventList(context) {
  const { options } = context;
  const {
    newMessageTopic, offlineMessageTopic,
  } = options;
  context.events = {
    [EVENT_TYPE.NEW_MESSAGE_EVENT]: newMessageTopic,
    [EVENT_TYPE.OFFLINE_EVENT]: offlineMessageTopic,
  };
  context.listenerEvents = [newMessageTopic];
  return context;
}

/**
 * Fanout's devices from profile-ms's session rows, as in the monolith: a
 * device counts from sign-in, so a message sent before its first socket is
 * queued for it instead of dropped. Without the endpoint, from the redis
 * registry, which learns a device only at its first socket.
 */
function initDeviceDirectory(context) {
  const { profileMsEndpoint } = context.options;
  if (profileMsEndpoint) {
    const profile = new HttpClient(profileMsEndpoint);
    context.deliveryManager.deviceDirectory = (userIds) =>
      profile.post('/_internal/devices', { user_ids: userIds });
  }
  return context;
}

async function initResources(options) {
  let context = await initDefaultResources(options)
    .then(ChannelServiceClient.init)
    .then(DeliveryManager.init)
    .then(initDeviceDirectory)
    .then(UndeliveredQueue.init)
    .then(prepareEventList);

  context = await eventStore.initializeEventStore({
    producer: true,
    consumer: true,
    decodeMessageCb: () => EnvelopeEvent
  })(context);
  return context;
}

function parseOptions(argv) {
  let cmd = initDefaultOptions();
  cmd = eventStore.addEventStoreOptions(cmd);
  cmd = ChannelServiceClient.addOptions(cmd);
  cmd = DeliveryManager.addOptions(cmd);
  cmd = UndeliveredQueue.addOptions(cmd);
  cmd = cmd
    .option(
      '--offline-message-topic <offline-message-topic>',
      'Used by producer to produce new message for offline'
    )
    .option(
      '--new-message-topic <new-message-topic>',
      'Used by consumer to consume for new message.'
    )
    .option(
      '--profile-ms-endpoint <profile-ms-endpoint>',
      'Base url for profile service: fanout reads its devices there (recommended)'
    )
    .option(
      '--message-max-retries <message-max-retries>',
      'Max no of retries to deliver message (default value is 3)',
      (value) => Number(value),
      3
    );
  return cmd.parse(argv).opts();
}

class MessageDeliveryWorker extends ServiceBase {
  constructor(context) {
    super(context);
    this.maxRetryCount = this.options.messageMaxRetries;

    /** @type {import('../../libs/event-store/iEventStore').IEventStore} */
    this.eventStore = this.context.eventStore;
    this.events = this.context.events;

    /** @type { import('../../libs/channel-service-client').ChannelServiceClient } */
    this.channelClient = this.context.channelServiceClient;

    /** @type { import('../../libs/delivery-manager').DeliveryManager } */
    this.deliveryManager = this.context.deliveryManager;

    /** @type { import('../../libs/delivery-manager/undelivered-queue').UndeliveredQueue } */
    this.undeliveredQueue = this.context.undeliveredQueue;

    this.tickTimes = new TickTimes();
  }

  init() {
    this.eventStore.on = async (event, message, key) => {
      await this.onMessage(message, key);
    };
    // The v3 fanout bus carries stamped envelopes, not v2 `Message`s.
    this.deliveryManager.eventArg = EnvelopeEvent;
    this.deliveryManager.offlineMessageHandler = this.handleOfflineMessage.bind(this);

    this.tickTimer = setInterval(() => this.reportTickTimes(), TICK_REPORT_MS);
    this.tickTimer.unref();
  }

  /** One log line an hour, and at shutdown: how long the double tick took (`TickTimes`). */
  reportTickTimes() {
    const times = this.tickTimes.take();
    if (times) this.log.info('Tick times', times);
  }

  /**
   * SYNC_PROTOCOL.md §10.3 step 1 — resolve the recipient set and fan out.
   * Members come from channel-ms unless the publisher spelled them out: a
   * server-authored event (REST-write bridge, §10.2) or a DM, whose members
   * are derived from the channel id and have no row (trim 4).
   * @param {EnvelopeEvent} event
   */
  async onMessage(event) {
    this.tickTimes.received(event);
    const members = event.hasRecipients()
      ? event.recipients
      : [...(await this.channelClient.members(event.channelId))];

    // A server-authored event carries no sending device: its actor is not a
    // reader at all, as before the trim. A client's envelope is for every
    // member, the sender's user included; only its sending device is left
    // out (TRIM_4_12_CONTRACT §7-§8), at the read and at the push below.
    // ponytail: at max_devices > 1 the actor's other devices would miss
    // channel events until channel-ms threads its `x-device` into the fanout.
    const sending = event.senderSubject;
    const readers = sending ? members : members.filter((id) => id !== event.senderUserId);

    // §10.3 step 2 — on the timeline before any device is pushed to, stored
    // once for all its readers: a push into a socket that died is still there
    // from the device's pointer on, on its next pull (§10.6), until it
    // expires (its sender's `ttl_sec`, at most and by default 30 days; a
    // receipt 7, decision 218). Stored as the wire Envelope the push carries.
    // Ephemeral envelopes (typing) are worthless once missed: never stored.
    if (!event.ephemeral && readers.length) {
      const { envelope } = event;
      await this.undeliveredQueue.append({
        opId: envelope.opId,
        ts: envelope.serverTimestampMs,
        expiresAt: expiryOf(envelope),
        recipients: readers,
        sender: envelope.senderUserId || '',
        senderDevice: event.senderDevice,
        envelope: event.toEnvelopeBytes()
      });
    }

    const recipients = (await this.deliveryManager.subjects(readers))
      .filter((subject) => subject !== sending);
    if (!recipients.length) {
      this.log.info(`No fanout recipients for channel ${event.channelId}`);
      return;
    }
    event.setRecipients(recipients);
    this.tickTimes.sent(event);
    await this.deliveryManager.dispatch(event);
  }

  /**
   * SYNC_PROTOCOL.md §10.3 step 4 — every subject delivery-manager could not
   * reach (already on the timeline) gets an offline-message event so
   * notification-ms fires the Web Push wake (§12.1; it owns the debounce),
   * keyed per `(user_id, device_id)`.
   * @param {EnvelopeEvent} event
   */
  async handleOfflineMessage(event) {
    if (event.ephemeral) return;
    this.tickTimes.pushed(event);
    await Promise.all(event.recipients.map(async (subject) => {
      await this.eventStore.emit(this.events[EVENT_TYPE.OFFLINE_EVENT], event, subject);
      this.statsClient.increment({
        stat: 'message.undelivered.count',
        tags: { user: subject.split(':')[0] }
      });
    }));
  }

  async shutdown() {
    clearInterval(this.tickTimer);
    this.reportTickTimes();
    await this.eventStore.dispose();
    await this.undeliveredQueue.dispose();
  }
}

if (asMain) {
  const argv = resolveEnvVariables(process.argv);
  const options = parseOptions(argv);
  initResources(options)
    .then(async (context) => {
      await new MessageDeliveryWorker(context).run();
    })
    .catch(async (error) => {
      // eslint-disable-next-line no-console
      console.error('Failed to initialized Message delivery Worker', error);
      process.exit(1);
    });
}

module.exports = {
  MessageDeliveryWorker,
  parseOptions,
  initResources,
  initDeviceDirectory,
  prepareEventList
}
