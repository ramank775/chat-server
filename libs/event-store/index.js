const { Command } = require('commander');
const { IEventStore } = require('./iEventStore')
const { IEventArg } = require('./iEventArg')

/**
 * What --event-store can name. Each is loaded only when it is named, so a
 * server that uses neither NATS nor Kafka never loads their libraries. A new
 * one is a package under vendors/ that extends IEventStore, and a line here.
 */
/* eslint-disable global-require */
const EVENT_STORE = {
  memory: () => require('./memory'),
  nats: () => require('@vendor/nats'),
  kafka: () => require('@vendor/kafka')
};
/* eslint-enable global-require */

/**
 * Add command line options for event store
 * @param {import('commander').Command} cmd
 * @returns {import('commander').Command}
 */
function addOptions(cmd) {
  return cmd.option('--event-store <event-source>', 'Which event store to use (kafka, nats, memory)', 'nats');
}

/**
 * Initialize Eventstore
 * @param {import('./iEventStore').InitOptions} options
 */
function initialize(options) {
  return async (context) => {
    const { eventStore } = context.options;
    const load = EVENT_STORE[eventStore];
    if (!load) throw new Error(`${eventStore} is not a registered event store`);
    const store = load();
    if (store.initOptions) {
      // its own flags, unknown to the service until now
      const cmd = new Command().allowUnknownOption().allowExcessArguments();
      Object.assign(context.options, store.initOptions(cmd).parse(process.argv).opts());
    }
    context.eventStore = await store.initialize(context, options);
    return context;
  };
}

module.exports = {
  IEventStore,
  IEventArg,
  addEventStoreOptions: addOptions,
  initializeEventStore: initialize
}
