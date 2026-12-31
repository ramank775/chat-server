# Vartalap chat server

The server for [Vartalap](https://vartalap.one9x.org), a private space for
your family and close friends. The Android app is
[ramank775/vartalap](https://github.com/ramank775/vartalap).

Node.js (20 or newer; CI and the Docker image use 22) on Fastify. It runs as
one process (the monolith, used in production) or as separate microservices.
Production runs the monolith with Postgres at `vartalapapp.one9x.com`;
MongoDB is supported too.

## What it does

- **Sign-in** by phone number and OTP. Production texts the codes through
  Message Central VerifyNow, for Indian (+91) numbers; MSG91 is the other
  gateway it can use. For testing, codes can go to a Telegram chat or a mock
  sender.
- **No phone numbers stored.** The server keeps only an HMAC of each number
  keyed with `PHONE_PEPPER`; login, contact lookup and "who can find me"
  lists all match on that.
- **Accounts and connecting:** profiles, @usernames, discoverability
  (everyone, chosen people, nobody), contact lookup, invites, blocks and
  user reports.
- **Chats:** one-to-one chats and groups (up to 100 members). Messages go
  over a WebSocket (`/wss`) and are queued for offline devices for up to 30
  days (`/v3.0/sync/pending`).
- **Push wake-ups** with no message content: Web Push (VAPID) for UnifiedPush
  apps, and Firebase Cloud Messaging for the Play Store build.
- **Media:** the server signs upload and download links for an S3-compatible
  bucket (Cloudflare R2 in production, MinIO locally); phones talk to the
  bucket directly.
- **Timeline** posts (deleted after 24 hours), **occasion albums** (90 days),
  presence, and the public keys phones need for end-to-end encryption.
- **Forced updates:** `MIN_APP_BUILD` and `LATEST_APP_BUILD` refuse or nudge
  old app builds.

Chat messages, media, reactions, receipts and typing are end-to-end
encrypted on the phones (Signal protocol sessions, Sender Keys for groups);
the server stores public key bundles and relays ciphertext. Timeline posts,
album photos, profiles and group names are not end-to-end encrypted. The
[privacy policy](https://vartalap.one9x.org/privacy-policy) lists what the
server stores and for how long.

## Layout

| Path | What |
| ---- | ---- |
| `services/monolith.js` | Every service below in one process: no nginx, no Redis, no message bus. |
| `services/profile-ms` | Auth (OTP, sessions), profiles, usernames, discoverability, contact lookup, timeline, presence, device keys. |
| `services/channel-ms` | One-to-one chats, groups, invites, blocks, reports, albums. |
| `services/connection-gateway` | The WebSocket gateway. |
| `services/message-ms` | Pending messages over REST. |
| `services/message-delivery` | Delivery worker and the undelivered queue. |
| `services/notification-ms` | Push (Web Push, FCM). |
| `services/media-ms` | Media metadata and signed storage links. |
| `libs`, `helper` | Shared code: service base, database (Mongo, Postgres), cache, event store, delivery. |
| `proto` | Protobuf wire schema (envelopes, server events). |
| `vendors/message-central` | The VerifyNow API client (`@vendor/message-central`). |
| `vendors/msg91` | The MSG91 OTP Widget API client (`@vendor/msg91`). |
| `vendors/kafka` | The Kafka event store (`@vendor/kafka`), loaded only with `--event-store=kafka`. |
| `vendors/nats` | The NATS event store (`@vendor/nats`), loaded only with `--event-store=nats`. |
| `vendors/s3` | Signed links to an S3 bucket (`@vendor/s3`): AWS, Cloudflare R2, MinIO. |
| `test` | Unit tests; `test/conformance` runs against a live stack. |
| `deployment` | Docker Compose files, nginx and Caddy config, Helm chart, deployment guide. |
| `docs/openapi.yaml` | OpenAPI spec of the `/v3.0` REST API. |

## Development

```bash
npm ci
npm run lint
npm run test:infra   # mongo, redis and postgres in Docker
npm test             # TEST_DB=pg npm test for the Postgres backend
```

CI runs `npm test` once per backend (`TEST_DB=mongo` and `TEST_DB=pg`).

A local stack (the monolith, MongoDB, MinIO, mock SMS, a dev OTP endpoint at
`GET /v3.0/auth/dev/otp?phone=`) on port 8085, from an image of this
checkout:

```bash
docker build -t ramank775/chatserver:ci .
CHAT_SERVER_TAG=ci npm run monolith:up
```

Point the app at it as its
[README](https://github.com/ramank775/vartalap#build-and-run) shows.
`npm run test:conformance` runs `test/conformance` against a running stack
(`CONFORMANCE_BASE_URL`, default `http://localhost:8085`). The Postgres
variant, the microservice stack and the MinIO image caveat are in
[deployment/README.md](./deployment/README.md).

## Deployment

Production is `deployment/docker-compose.prod.yml`: the monolith and
Postgres behind the host's nginx or the bundled Caddy, Cloudflare R2 for
media, VerifyNow for OTPs, Web Push and FCM for wake-ups. The microservice
layout (`docker-compose.infra.yml` plus `docker-compose.yml`, NATS or Kafka,
Redis, and the Helm chart in `deployment/helm`) stays supported.

[deployment/README.md](./deployment/README.md) is the guide: first deploy,
upgrading, the phone pepper, OTP setup, forced updates, account deletion by
email, reports, backups and logs.

## Releases

Pushing a `v*` tag runs lint and the unit tests (Mongo and Postgres), builds
the Docker image, publishes `ramank775/chatserver:<tag>` (amd64 and arm64) to
Docker Hub, and runs the conformance suite against the microservice layout.
Pull requests to `v3.0` and `master` run lint, tests and the Docker build.

v3.0.0 was released on 2026-11-29 (image `ramank775/chatserver:v3.0.0`).
Work happens on the `v3.0` branch; `master` follows it at releases. The v2
server is on the `v2` branch.

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md) and the
[Code of Conduct](./CODE_OF_CONDUCT.md) (Contributor Covenant).

- Bugs: [open an issue](https://github.com/ramank775/chat-server/issues) or
  email reports-vartalap@one9x.org.
- Security issues: see [SECURITY.md](./SECURITY.md) (security@one9x.org).

## Links

- [Website](https://vartalap.one9x.org)
- [Privacy policy](https://vartalap.one9x.org/privacy-policy)
- [Terms of use](https://vartalap.one9x.org/terms)
- [Delete your account](https://vartalap.one9x.org/delete-account)
- [Android app: ramank775/vartalap](https://github.com/ramank775/vartalap)
- [Google Play](https://play.google.com/store/apps/details?id=com.one9x.vartalap)
- [App releases on GitHub](https://github.com/ramank775/vartalap/releases)

## License

[MIT](./LICENSE)

## Contact

vartalap@one9x.org, also for complaints to our Grievance Officer (see the
[privacy policy](https://vartalap.one9x.org/privacy-policy#grievance)).
