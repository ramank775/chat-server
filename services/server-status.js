const { GIT_HASH } = require('../libs/git-hash');

const DAY_MS = 24 * 60 * 60 * 1000;

/** Users and signed-in devices, from the database. */
async function pgCounts(pool) {
  const { rows } = await pool.query(`SELECT
    count(*) FILTER (WHERE deleted_at IS NULL) AS total,
    count(*) FILTER (WHERE deleted_at IS NULL AND created_at > now() - interval '1 day') AS day,
    count(*) FILTER (WHERE deleted_at IS NULL AND created_at > now() - interval '7 days') AS week,
    count(*) FILTER (WHERE deleted_at IS NOT NULL) AS deleted,
    (SELECT count(*) FROM sessions WHERE revoked_at IS NULL AND refresh_token_expires_at > now()) AS devices
    FROM users`);
  // count(*) is a bigint, which pg hands back as a string
  return Object.fromEntries(Object.entries(rows[0]).map(([key, value]) => [key, Number(value)]));
}

async function mongoCounts(db) {
  const now = Date.now();
  const users = db.collection('users');
  const live = { deletedAt: null };
  const [total, day, week, deleted, devices] = await Promise.all([
    users.countDocuments(live),
    users.countDocuments({ ...live, createdAt: { $gt: new Date(now - DAY_MS) } }),
    users.countDocuments({ ...live, createdAt: { $gt: new Date(now - 7 * DAY_MS) } }),
    users.countDocuments({ deletedAt: { $ne: null } }),
    db.collection('sessions').countDocuments({
      revokedAt: null,
      refreshTokenExpiresAt: { $gt: new Date(now) }
    })
  ]);
  return { total, day, week, deleted, devices };
}

/**
 * Decision 322: what `vartalap status` shows, for the monolith's loopback-only
 * `GET /_internal/status`.
 * ponytail: the counts come from the profile store's backend; a monolith
 * with users and sessions on different backends needs one query per store.
 * @param {{options: object, pgPool?: import('pg').Pool, mongoClient?: import('mongodb').MongoClient}} context
 * @param {Iterable<{here?: boolean, appBuild?: string}>} sockets the gateway's live sockets
 */
async function serverStatus(context, sockets) {
  const { options } = context;
  const counts = options.profileDb === 'pg'
    ? await pgCounts(context.pgPool)
    : await mongoCounts(context.mongoClient.db());
  let connected = 0;
  let onScreen = 0;
  const appBuilds = {};
  // eslint-disable-next-line no-restricted-syntax
  for (const ws of sockets) {
    connected += 1;
    if (ws.here) onScreen += 1;
    const build = ws.appBuild || 'unknown';
    appBuilds[build] = (appBuilds[build] || 0) + 1;
  }
  return {
    version: GIT_HASH,
    uptimeSec: Math.round(process.uptime()),
    node: process.version,
    database: options.profileDb,
    users: { total: counts.total, day: counts.day, week: counts.week, deleted: counts.deleted },
    devices: { signedIn: counts.devices, connected, onScreen },
    appBuilds
  };
}

module.exports = { serverStatus };
