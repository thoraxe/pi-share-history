# Project Structure

The repository is one npm package (`type: module`) that ships a Pi extension, a dependency-free Node HTTP service, a static browser client, and a reference Jira broker. There is no bundler and no HTTP framework.

## Module Map

| File/Directory | Key Symbols | Responsibility |
|---|---|---|
| `extension/index.ts` | default extension factory, `piHasBuiltInShare`, `detectPiHasBuiltInShare` | Registers share commands, captures session events, queues and flushes records, polls editor drafts, and persists owner state. |
| `extension/records.mjs` | `content`, `messageRecord`, `toolRecord`, `truncate` | Allowlist mapping from Pi messages/tool events to publishable records, plus truncation with the rule 3 marker. |
| `extension/snapshot.mjs` | `validateSnapshot`, `canonicalLocator`, `mediaTypeOf` | Snapshot `v1` reader: version, field types, `limits`, record allowlist, record cap, and the canonical `https` locator. |
| `extension/adapters/https-source.mjs` | `readSnapshot`, `AdapterError`, `__testTrust` | The `https` source adapter: one credential-free `GET`, HTTPS only, no redirect, 5 s timeout, 21 MiB cap, and one validated snapshot or one adapter error. |
| `extension/adapters/file-source.mjs` | `readSnapshot`, `AdapterError`, `KNOWN_KINDS` | The `file` source adapter: one read-only open under the source root, symlink resolution, a 21 MiB cap, UTF-8 JSON, the known-kind check, and one validated snapshot or one adapter error. |
| `extension/adapters/file-destination.mjs` | `writeSnapshot`, `savedSessionId` | The `file` destination adapter: the session id (or its digest), the rule 10 file name, validation before the write, and one atomic replace through a temporary file. |
| `extension/adapters/jira-source.mjs` | `readSnapshot`, `AdapterError`, `attachmentNameError`, `brokerField`, `startBroker`, `__testTimeout` | The `jira` source adapter: one broker call with the rule 4h locator as one argument, an empty standard input for the read, a 60 s stop, untrusted result validation, snapshot mapping with a derived `session.id`, and one validated snapshot or one adapter error. `startBroker` starts a `.js`/`.mjs` broker through `process.execPath`. |
| `extension/adapters/jira-destination.mjs` | `writeSnapshot`, `__testTimeout` | The `jira` destination adapter: snapshot validation before the broker starts, the rule 4h locator as the one argument, the snapshot as JSON on stdin, a 60 s stop, untrusted write-result validation, and one result or one adapter error. It throws the `AdapterError` of `jira-source.mjs` and reuses its `startBroker`. |
| `broker/jira-broker.mjs` | default CLI entry, `readFlow`, `writeFlow`, `loadConfig`, `loadMediaHost`, `performRequest`, `siteRequest`, `mediaRequest`, `statusError` | The reference Jira broker CLI: direct Jira Cloud REST v2 over `node:https` with Basic authentication on site-origin requests only, certificate verification, the `content` URI origin and HTTPS checks, one credential-free media redirect pinned by rule 11c to the media host from `PI_SHARE_JIRA_MEDIA_HOST`, the metadata `mimeType` check, the 21 MiB download cap, the multipart upload with the `file` field and the `X-Atlassian-Token: no-check` header, delete-before-upload through the singular delete path, one JSON config file, and one broker result with exit status zero. |
| `broker/README.md` | install steps | Broker install documentation: the clone install, the config file, the API token setup, and the file permission warning. |
| `broker/RELEASE-CHECKLIST.md` | checklist, run record table | The broker release checklist. It requires one recorded round-trip run against a real Jira Cloud site before a release that ships a broker change. |
| `server/index.mjs` | `createService`, `SCHEMA_VERSION`, `migrations`, `applyMigrations`, `body`, `notify`, `publicDraft` | HTTP routing, auth, SQLite schema, versioned migrations and queries, SSE fan-out, draft TTL, quota enforcement, static asset serving. |
| `web/app.js` | `refresh`, `renderTranscript`, `buildUnits`, `applyView`, `renderBody`, `renderDraft` | Directory and transcript rendering, Read/Advanced modes, tool groups, SSE-driven refresh, follow-live, search, Markdown toggle wiring. |
| `web/markdown.js` | `window.PiMarkdown.render` | Marked + DOMPurify setup with escaped HTML, image placeholders, fixed tag/attribute allowlist. |
| `web/theme.js` | theme IIFE, `nextPreference` | Applies stored/system theme before paint, cycles themes, syncs tabs. |
| `web/index.html` | `data-base-path`, `__BASE_PATH__` placeholders | Single HTML shell for both directory and transcript routes. |
| `web/style.css` | theme tokens, layout classes | Light/dark token sets keyed on `data-theme`, transcript layout, draft panel. |
| `web/vendor/` | `marked.umd.js`, `purify.min.js`, licenses | Pinned third-party browser libraries committed for offline serving. |
| `scripts/vendor-web.mjs` | copy loops | Reproduces `web/vendor/` from pinned devDependencies. |
| `scripts/backup.mjs` | `backupInto`, CLI block | Operator backup: one consistent SQLite copy through `VACUUM INTO`. |
| `test/*.test.mjs` | `node:test` cases | Service API, subpath routing, extension lifecycle, records, drafts, theme, Markdown, viewer modes. |
| `compose.yaml`, `Dockerfile` | `history` service, volume `history-data` | Container build and localhost-bound deployment. |
| `deploy/Caddyfile` | site block, legacy redirect | TLS termination and prefix-preserving reverse proxy template. |

## Key Entry Points

- Service process: the bottom block of `server/index.mjs` reads `DATA_DIR`, `UPLOAD_KEY`, `PUBLIC_URL`, `PORT`, and `HOST`. It creates the service, starts the listener, and closes on `SIGINT`/`SIGTERM`.
- Extension: Pi calls the default export of `extension/index.ts` with the `ExtensionAPI`. It registers events and commands, then returns after the version check.
- Browser: `web/index.html` loads `theme.js` synchronously in `<head>` and defers the rest. `app.js` starts `refresh()` immediately and opens SSE when the path matches `/s/<id>`.
- Tests: `npm test` runs `node --test test/*.test.mjs`. The tests import `createService` directly or load web modules into jsdom.

## Naming Conventions

- ESM everywhere. Server and extension helpers are small top-level functions, not classes.
- Share ids and owner keys are 24 random bytes encoded as base64url (32 characters). The service stores only hashes of owner keys.
- Record ids are namespaced by prefix: `message:`, `result:`, `tool:`, `branch:`, and `entry:`.
- Custom Pi entries are namespaced strings that end with a version, e.g. `pi-share-history-owner-v1`.
- Browser globals are namespaced as `window.PiMarkdown`. The theme and app modules are IIFEs or top-level scripts with no exports.
