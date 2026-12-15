# Testing and Deployment

Tests run on `node:test` with no test framework dependency. The service tests import `createService` directly. The extension tests import the TypeScript entry, and Node 22 strips the types. The browser tests load the real scripts into jsdom.

## Module Map

| File | Key Symbols | Responsibility |
|---|---|---|
| `test/service.test.mjs` | temp-dir `createService`, `fetch` helper | Auth, multi-publisher isolation, SSE, restart persistence, revoke/delete, quota rollback, config validation, record allowlist. |
| `test/extension.test.mjs` | fake `pi` and `ctx` objects, `publishShare()`, `snapshotFor()`, `serveSnapshot()`, `withFileRoot()`, `withJira()`, `saveBranch()` | Full lifecycle against a real service at `/` and `/pi-history`, record mapping for messages and tools including history capture, `/share` version detection, `/share continue` import coverage for the `share`, `url`, `file`, and `jira` kinds, and `/share save` and `/share push jira` coverage. |
| `test/snapshot.test.mjs` | `snapshot()` fixture | Snapshot `v1` reader rules: version, top-level and nested fields, `limits`, the record allowlist, and the canonical `https` locator. |
| `test/https-source.test.mjs` | `serve()` TLS server, `snapshot()` fixture | `https` source transport: one credential-free `GET`, media type, redirect, status, JSON body, 21 MiB cap, 5 s timeout, certificate check, and adapter error text. |
| `test/file-source.test.mjs` | `sourceRoot()`, `snapshotFor()` fixture | `file` source reads: one read-only open, symlink resolution and the root check, a directory or missing file, UTF-8 and JSON failures, the 21 MiB cap, the known-kind check, the file-name locator check, and the kept `session.id`. |
| `test/jira-source.test.mjs` | `withBroker()`, `contentFor()` fixture | `jira` source reads: one broker call with the locator as one argument, candidate resolution, the derived session id and title, broker failures, malformed broker output, a wrong issue key or attachment name, the 5 s broker stop, the 21 MiB output cap, and content validation failures. |
| `test/jira-destination.test.mjs` | `withBroker()` write-mode fixture, `snapshotFor()` fixture | `jira` destination writes: one broker call with the locator as one argument and the snapshot on standard input, the delete-before-upload replace, broker failures, malformed write results, the 5 s broker stop, and snapshot validation failures that start no broker. |
| `test/fixtures/jira-broker.mjs` | `PI_SHARE_FAKE_BROKER_*` environment | A fake Jira credential broker for the `jira` source and destination kinds. It emulates the broker result shapes of rules 18v and 19p. Its write flow takes the snapshot on standard input and records it on a fake ticket store with the delete-before-upload replace of rule 19n, so no test reaches a live Jira instance. |
| `test/backup.test.mjs` | temp-dir service, `backupInto()` | Operator backup tooling: a consistent `VACUUM INTO` copy with the same schema and data, and the refusal to overwrite an existing file. |
| `test/drafts.test.mjs` | `fixture`, `until`, jsdom viewer | Owner-only/ephemeral drafts, revision ordering, submission without duplicates, expiry, disconnect cleanup. |
| `test/subpath.test.mjs` | prefix fixtures | Prefixed API/assets/SSE, canonical redirect, legacy link handling, client URL construction. |
| `test/markdown.test.mjs` | `browser()`, `modeViewer()`, `placeReader()`, `copyButtons()`, jsdom | Rendering, sanitization, raw HTML/image blocking, toggle persistence, fail-closed behavior, Read/Advanced modes, empty-record hiding, record roles, tool groups, metadata visibility, compact share state, new-activity pill, record anchors, deep links, copy-link actions. |
| `test/theme.test.mjs` | jsdom with mocked `matchMedia` | Pre-paint theme, cycle order, storage sync, blocked storage. |
| `test/migrations.test.mjs` | fixture loop, crafted databases, spawned CLI | Schema version in `/health`, fixture migration without data loss, newer-database refusal, failed-migration rollback, startup log. |
| `test/fixtures/tls/` | `ca.pem`, `server.pem`, `server-key.pem`, `other-server.pem`, `other-server-key.pem` | Local HTTPS endpoint for the `url` kind. The keys are test-only. Each certificate is valid for 25 years, so `npm test` keeps working. |
| `test/fixtures/schema-0.sqlite` | v0.1.0 tables and sample rows | One released schema version per fixture. The migration test copies each fixture and opens it with `createService` (rule 24). |
| `.github/workflows/test.yml` | `pull_request`, `push` on `main` | Installs dev dependencies and runs `npm test` before merge. |
| `Dockerfile` | node:22-bookworm-slim stages | Copies only `package.json`, `server/`, and `web/`. Creates `/data`. Runs as `node`. No npm install. |
| `compose.yaml` | `history` service, `history-data` volume | Requires `UPLOAD_KEY`/`PUBLIC_URL`, binds `127.0.0.1:9080`, caps memory at 512 MB, rotates logs. |
| `deploy/Caddyfile` | `logs.example.com` site, `@legacy` matcher | TLS, `/pi-history` 308 redirect, and a prefix-preserving reverse proxy with `flush_interval -1`. It also redirects legacy `/s/<id>` links and returns 404 at the root. |
| `deploy/openshift/` | `deployment.yaml`, `service.yaml`, `route.yaml`, `pvc.yaml`, `configmap.yaml`, `netpol-allow-router.yaml`, `deploy.sh` | Runs the released image in an OpenShift project. The cluster pulls the image. There is no in-cluster build. The README in that directory covers install, upgrade, and rollback. |
| `.dockerignore` | — | Keeps `.env`, `.git`, `node_modules`, `data`, `test`, `extension` out of the image. |
| `scripts/vendor-web.mjs` | copy list | Copies pinned Marked/DOMPurify builds and licenses into `web/vendor/`. |
| `scripts/backup.mjs` | `backupInto()` | Operator backup: one consistent SQLite copy of `history.sqlite` through `VACUUM INTO`. Runs as `npm run backup -- <data dir> <backup file>`. |

## Data Flow

1. `npm ci --legacy-peer-deps --ignore-scripts` installs the dev dependencies (`marked`, `dompurify`, `jsdom`). The service itself needs none.
2. `npm test` runs every `test/*.test.mjs`. The tests open services on port `0` and use `mkdtemp` directories. They close and delete these in `finally`.
3. Deployment builds the image, mounts `history-data` at `/data`, and exposes 9080 only on loopback.
4. Caddy terminates TLS on 80/443, redirects `/pi-history` to `/pi-history/`, forwards under that prefix, and streams SSE without buffering.

## Key Abstractions

- **Fake Pi harness.** Tests hand the extension a plain object with `on`, `registerCommand`, and `appendEntry`, plus a `ctx` with `sessionManager.getBranch`, `sessionManager.getSessionId`, and a scripted `ui`. This exercises real handlers without a Pi process.
- **The fake harness supplies the session seams.** `ctx` also holds `isIdle()`, `waitForIdle()`, and `newSession({ setup, withSession })`. The fake `newSession` emits `session_shutdown` on the old instance, boots a second extension instance with its own branch, then runs `setup` with a `SessionManager` whose `appendCustomEntry`, `appendMessage`, and `appendCustomMessageEntry` push entries. A `beforeReplace` option captures the state that the extension leaves before teardown, so a test can assert that a stop and a flush happen before the replacement. `waitForIdle` and `confirm` are scriptable, and the import's 60 s timeout runs on `node:test` mock timers.
- **The fake Jira broker is a Node script driven by the environment.** `test/fixtures/jira-broker.mjs` reads its mode from `PI_SHARE_FAKE_BROKER_MODE`, the flow from `PI_SHARE_FAKE_BROKER_FLOW`, the content body from a file, and records each start in a log file, so a test asserts the one argument and that a rejected locator starts no broker. The write flow takes the snapshot from standard input and updates `PI_SHARE_FAKE_BROKER_STORE`, the fake ticket, with the delete-before-upload replace of rule 19n. A read with a configured store resolves the attachment from that ticket instead of the content file, so a push and a later `continue --from jira` share one fake ticket. The tests start it as `process.execPath` with `NODE_OPTIONS=--import` pointing at the fixture, so one shell-free spawn works on POSIX and Windows. Node resolves the main-entry argument to an absolute path, so the fixture undoes that resolution to recover the locator; a valid locator holds exactly one `/` and no `\`, so the reconstruction is exact. The `hang` mode blocks with `Atomics.wait`, so the process stays alive until the adapter stops it. The adapters' `__testTimeout` seams keep that test fast while production keeps the 5 s stop.
- **Import coverage.** `test/extension.test.mjs` reads a real source share through `publishShare()`, which creates a share and posts its records in 200-record batches. The tests cover a full import, a missing share, a revoked share, an empty share, a share over 2,000 records, a self-import, a missing service URL, an invalid argument, a foreign origin, a network or service read failure, a declined confirmation, a busy agent, and a later publish. They assert the marker fields, record order, same-role order after a publish, roles, custom message `customType`, absent sensitive fields, absent tool call and tool result messages, no agent turn, no share creation, and an unchanged source share. A `service` option raises the real `maxRecords` quota to make a flush fail, so the stop and warning paths run against a real service error. The `url`, `file`, and `jira` kinds reuse the same confirmation, idle-wait, and replacement flow, so their tests assert the marker, roles, and no-publish behavior in the same way.
- **jsdom with `runScripts: 'outside-only'`.** Tests `eval` the committed browser assets in a simulated page. No network is used. `modeViewer()` also stubs `navigator.clipboard` and `scrollIntoView`, and it captures the `setTimeout` callbacks, so a test drives the 2 s highlight and note timers without a wait.
- **Real HTTP against ephemeral ports.** The service, subpath, and extension tests use `fetch` against a listening service, not a mock. The `url` kind uses a real HTTPS server on a loopback port with the committed fixture certificate.
- **The test process trusts the committed certificate.** `test/extension.test.mjs` sets the adapter's `__testTrust.ca` seam to `test/fixtures/tls/ca.pem` before it starts a server. Production sets no `ca` and no `__testTrust.ca`, so the default store applies and only a certificate that verifies is accepted. `test/https-source.test.mjs` passes the same CA as a request option and uses the untrusted pair to prove the verification failure.
- **Fixture databases.** `test/fixtures/schema-<version>.sqlite` holds one database for each released schema version. The migration test compares the filename version set with versions `0` through `SCHEMA_VERSION - 1`, copies each file, migrates it, and compares every pre-migration column and row. The filename version must equal `PRAGMA user_version`. A fixture uses rollback-journal mode, not WAL, so `copyFileSync` captures it in one file. Each fixture holds at least one `shares` row and one `records` row. To add one, run the previous release against a temporary `DATA_DIR`, create one share and one record, stop the service, and copy `history.sqlite`; verify its version and remove any `-wal` or `-shm` file (rule 24).
- **Save coverage.** `test/extension.test.mjs` runs `/share save` against a fixed branch with a fake session id. The tests cover a full save and a later `--from file` import of that file, a re-save, an unset or invalid source root, an empty branch, a branch over 10,000 records, a branch over 2,000 records with the import-limit note, a digest session id, and a symbolic link that leaves the root. They assert the rule 1 fields, the file name, the record order, the absent secrets, one file in the root, no publish, and no owner entry.
- **Push coverage.** `test/extension.test.mjs` runs `/share push jira` against a fixed branch with the write-mode fake broker. The tests cover a full push and a later `--from jira` import from that ticket, a repeated push with a decoy attachment that stays, the grammar and locator errors, a declined confirmation, the site and broker configuration errors, every broker failure of rule 19o, every malformed write result of rule 46g, an oversize snapshot, and branches over 2,000 and 10,000 records. They assert the broker argument and input, the confirmation text, the absent secrets, a valid pushed snapshot, no publish, no owner entry, no live start, and an unchanged session after a failure.
- **Vendored assets are part of the repository.** `npm run vendor:web` is the only supported refresh path. Production reads the committed files.

## Integration Points

| Consumer | Provider | Mechanism |
|---|---|---|
| Tests | Service | Direct `createService` import plus real HTTP. |
| Tests | Extension | Direct import of `extension/index.ts`. Node 22 strips the types. |
| Tests | Browser assets | `readFileSync` + jsdom `window.eval`. |
| Compose | Image | Environment injection and named volume. |
| Caddy | Service | Reverse proxy on `127.0.0.1:9080`, prefix preserved. |

## Implementation Notes

- Tests assume Node 22.18+ (type stripping and `node:sqlite`). A run on an older Node fails at import.
- Extension tests change `process.env.PI_SHARE_URL`/`PI_SHARE_KEY` and restore them in `finally`. The jira tests also change `PI_SHARE_JIRA_SITE`, `PI_SHARE_JIRA_BROKER`, `NODE_OPTIONS`, and the `PI_SHARE_FAKE_BROKER_*` entries through `withJira()`, which restores every entry. They must not run at the same time as other tests that use those variables.
- The image deliberately excludes `extension/` and `test/`. The service never imports them.
- Do not use Caddy `handle_path` for `/pi-history/*`. It strips the prefix that the service expects.
- After a Marked or DOMPurify version change, update the exact devDependency versions. Then rerun `npm ci` and `npm run vendor:web`. Commit the regenerated assets, their licenses, and the lockfile.
- `deploy/Caddyfile` and the deploy hosts in the README are examples. Replace the hostname before you deploy.
- The startup-log test spawns `server/index.mjs` on port `0`, waits for the `schema version` line, then kills the child before it removes the data directory.
- The OpenShift Deployment pins a full release tag. Do not add an in-cluster build. A cluster-side build produces a second artifact that can drift from the released image. Upgrade by changing the image reference.

## Verification

Unit tests cover API, persistence, routing, and the extension lifecycle. They also cover imports from a share, from an HTTPS snapshot, from a local snapshot file, and from a Jira attachment through the fake broker, plus `/share save` and a push to a Jira ticket through the fake broker. The rest of the suite covers the snapshot reader, the `https` source transport, the `file` source transport, the `jira` source transport, the `jira` destination transport, the backup tooling, drafts, theme, Markdown, viewer modes, and the new-activity count. Browser interaction, real proxies, production TLS, and container restarts still require manual verification.
