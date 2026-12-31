/**
 * @typedef {import('./iEventArg').IEventArg} IEventArg
 */
/**
 * @typedef {{producer: boolean; consumer: boolean; decodeMessageCb: (topic: string) => IEventArg }} InitOptions
 */

class IEventStore {
  // eslint-disable-next-line class-methods-use-this
  #on = async () => {
    throw new Error("Not Implemented Exception")
  };

  #listening = Promise.withResolvers();

  constructor() {
    if (new.target === IEventStore) {
      throw new TypeError("Cannot construct IEventStore instances directly");
    }
  }


  /**
   * The function that gets new events, set by the service once it is ready
   * @type {(event: string, args: IEventArg, key: string) => Promise<void>}
   */
  get on() {
    return this.#on;
  }

  set on(handler) {
    this.#on = handler;
    this.#listening.resolve();
  }

  /**
   * Resolves once a service has set `on`. A store that has events waiting at
   * startup reads none before, or they would fail for want of a handler.
   */
  get listening() {
    return this.#listening.promise;
  }

  /**
   * @abstract
   * Initialize event store.
   * Use this function to connect to remote host or
   * perform any async setup operation
   * @param {InitOptions} _options 
   */
  /* eslint-disable-next-line class-methods-use-this, no-empty-function */
  async init(_options) { }

  /**
   * @abstract
   * Emit an new event to event store
   * @param {string} _event Name of the event
   * @param {IEventArg} _args Event arguments
   * @param {string} key Event grouping key
   */
  // eslint-disable-next-line class-methods-use-this
  async emit(_event, _args, _key) {
    throw new Error("Not Implemented Exception");
  }

  /**
   * Dispose the event store
   */
  /* eslint-disable-next-line class-methods-use-this, no-empty-function */
  async dispose() { }
}

module.exports = {
  IEventStore
};
