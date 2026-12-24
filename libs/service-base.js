const commander = require('commander');
const logger = require('./logger');
const statsClient = require('./stats-client');

async function initLogger(context) {
  context.log = logger.init(context.options);
  return context;
}

async function initDefaultResources(options) {
  let ctx = {
    options: options || {},
  };
  ctx = await initLogger(ctx);
  ctx = await statsClient.initializeStatsClient(ctx);
  return ctx;
}



function initDefaultOptions() {
  // the monolith gives every service the whole argv, so each one sees flags
  // that belong to the others
  let cmd = new commander.Command('my name').allowUnknownOption().allowExcessArguments();
  // option groups overlap (two stores both bring the mongo flags), and
  // commander throws on a repeat: skip one that is written the same
  const { addOption } = cmd;
  cmd.addOption = (option) =>
    cmd.options.some(({ flags }) => flags === option.flags) ? cmd : addOption.call(cmd, option);
  cmd
    .option('--app-name <app-name>', 'application name')
    .option('--log-level <log-level>', 'logging level debug/info/error', 'info')
    .option('--debug', 'enable debug mode (set log level to debug)', false);
  cmd.usage('help').on('help', () => {
    cmd.help();
    process.exit(0);
  });
  cmd = statsClient.addStatsClientOptions(cmd);
  return cmd;
}

function resolveEnvVariables(options) {
  for (let index = 0; index < options.length; index += 1) {
    if (typeof options[index] === 'string') {
      options[index] = options[index].replace(/\${([A-Z0-9_]*)}/gi, (_, n) => process.env[n]);
    }
  }

  return options;
}

class ServiceBase {
  constructor(context) {
    this.context = context;
    this.options = context.options;
    this.log = context.log;
    this.statsClient = context.statsClient;
  }

  // eslint-disable-next-line class-methods-use-this
  init() { }

  async run() {
    this.log.info(
      `Starting service with options ${JSON.stringify(this.options, (key, value) => {
        if (/(Password|Pass|Secret|Key|KeyId|Cert|Token|Jwt|Pepper)$/i.test(key)) return '*****';
        // the password inside a connection string (`--pg-url`)
        return typeof value === 'string' ? value.replace(/(\/\/[^:/@\s]+:)[^@\s]*@/, '$1*****@') : value;
      })}`
    );
    // awaited: a standalone http service listens right after, on the server
    // its init creates (profile-ms runs its phone migration first)
    await this.init();
    this.handleError();
    return this;
  }

  handleError() {
    process.on('unhandledRejection', (reason, _promise) => {
      this.log.error(`unhandledRejection: Reason:`, reason, {});
      if (reason.stack) {
        this.log.error(`unhandledRejection: Stack:`, reason.stack, {});
      }
    });

    process.on('uncaughtException', (err) => {
      this.log.error('[2] uncaughtException: ', err, {});
    });

    process.on('SIGTERM', () => this._shutdown());
    process.on('SIGINT', () => this._shutdown());
  }

  /* eslint-disable-next-line class-methods-use-this, no-empty-function */
  async shutdown() { }

  async _shutdown() {
    this.log.info('Shutting down service');
    try {
      await this.shutdown();
      process.exit(0);
    } catch (error) {
      this.log.error('Error while shutdown the application gracefully', error);
      process.exit(1);
    }
  }
}

module.exports = {
  ServiceBase,
  initDefaultResources,
  initDefaultOptions,
  resolveEnvVariables
};
