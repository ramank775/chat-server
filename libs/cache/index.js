const { LocalCache } = require('./local-cache');

function addMemCacheOptions(cmd) {
  cmd = cmd
    .option('--cache-type <cache-type>', 'Type of cache service (local, redis)', 'local')
    .option('--redis-endpoint <redis-endpoint>', 'Redis endpoint to connet with in case of cache type redis', '127.0.0.1:6379')
  return cmd;
}

async function initMemCache(context) {
  const { cacheType } = context.options;
  let memCache;
  switch (cacheType) {
    case 'local':
      memCache = new LocalCache();
      break;
    case 'redis': {
      // eslint-disable-next-line global-require
      const { RedisCache } = require('./redis-cache');
      memCache = new RedisCache(context.options)
      break;
    }
    default:
      memCache = new LocalCache();
      break;
  }
  context.memCache = memCache;
  return context;
}

/** The app build a `user_id:device_id` last pulled with: message-ms -> notification-ms. */
const appBuildKey = (subject) => `app-build:${subject}`;

module.exports = {
  appBuildKey,
  addMemCacheOptions,
  initMemCache
}
