#!/usr/bin/env node
/* eslint-disable no-console */
const { program } = require('commander');

/** Decision 322: a look inside the running server, like nextcloud's occ. */
function duration(sec) {
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return `${d}d ${h}h ${m}m`;
}

function print(s) {
  const builds = Object.entries(s.appBuilds)
    .sort(([a], [b]) => b.localeCompare(a, undefined, { numeric: true }))
    .map(([build, n]) => `${build}: ${n}`)
    .join(', ');
  console.log(`Server      ${s.version}, up ${duration(s.uptimeSec)} (node ${s.node}, ${s.database})`);
  console.log(
    `Users       ${s.users.total} (+${s.users.day} in 24h, +${s.users.week} in 7 days), ${s.users.deleted} deleted`
  );
  console.log(
    `Devices     ${s.devices.signedIn} signed in, ${s.devices.connected} connected, ${s.devices.onScreen} with the app open`
  );
  console.log(`App builds  ${builds || 'none connected'}`);
}

program
  .name('vartalap')
  .description('Look inside the running server. Run it in the app container: docker compose exec app vartalap status');

program
  .command('status')
  .description('version, uptime, users, devices and the app builds connected')
  .option('--url <url>', 'the server, from inside its container', 'http://127.0.0.1:8000')
  .option('--json', 'print the raw JSON')
  .action(async ({ url, json }) => {
    const res = await fetch(`${url}/_internal/status`);
    if (!res.ok) throw new Error(`${url} answered ${res.status}`);
    const status = await res.json();
    if (json) console.log(JSON.stringify(status, null, 2));
    else print(status);
  });

program.parseAsync().catch((error) => {
  // fetch's own message is just "fetch failed"; the cause says why
  console.error(`vartalap: ${error.cause?.message || error.message}`);
  process.exit(1);
});
