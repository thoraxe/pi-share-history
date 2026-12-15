# Extension Sync

`extension/index.ts` exports the Pi extension factory. All publishing state lives in closure variables created per Pi session. Module-level code is limited to pure helpers: the version check, the `/share continue` argument parser, and the locator normalizers. It also holds the imported message shape and the import marker reader. `extension/snapshot.mjs` holds snapshot `v1` validation, and `extension/adapters/` holds the source adapters and the `file` destination adapter.

## Module Map

| Symbol | Responsibility |
|---|---|
| `piHasBuiltInShare`, `detectPiHasBuiltInShare` | Decides whether `/share` can be registered by parsing the Pi `VERSION` export. |
| default factory | Wires events, commands, timers, and the draft poller. |
| `server()` | Validates `PI_SHARE_URL` and returns the normalized base URL. |
| `request()` | JSON `fetch` with Bearer auth, redirect rejection, and a 5 s timeout. |
| `shareIdFromArgument()` | Maps one `/share continue` share locator (share id or viewer URL) to a share id, or throws the usage error. |
| `continueSource()` | Maps the `/share continue` argument to `{kind, locator}`. A bare argument keeps the `share` kind. `--from <kind> <locator>` takes exactly three tokens, and an unknown kind is a usage error. Rules 39k and 43a: `--from file` and `--from jira` take the rest of the argument as one locator, so a path may hold a space. |
| `urlLocator()` | Applies `canonicalLocator()` and turns a rejection into the usage error. |
| `fileRoot()`, `fileNameOf()` | Validate `PI_SHARE_FILE_ROOT` as an absolute directory (rules 39d and 41b), then resolve a publisher path to the bare file name directly under the root (rule 39a). A path outside the root is a usage error. |
| `jiraSite()`, `jiraBroker()`, `jiraTicket()` | Validate `PI_SHARE_JIRA_SITE` as an absolute HTTPS URL with no path, query string, fragment, or user info (rule 43e), validate `PI_SHARE_JIRA_BROKER` as an absolute path (rule 43f), then parse the ticket URL (rules 43b and 43c). The fragment name is the exact raw text after the first `#`, never percent-decoded. A rejection is a usage error that starts no broker. |
| `savedRecords()`, `saveSnapshot()` | Build the save snapshot from the current branch in branch order (rules 41f and 41m), set the title, timestamps, and limits (rules 41e, 41g, and 7a), and hand it to the `file` destination adapter. The save publishes nothing and needs no service URL (rules 41 and 41k). |
| `continueFrom()`, `continueFromShare()`, `continueFromUrl()`, `continueFromFile()`, `continueFromJira()` | Select the source adapter from the kind token, read the source, and check the records before any change. |
| `importableRecords()`, `replaceWithImport()` | Apply the 2,000-record and non-empty-text checks, then confirm, wait for idle, flush, stop, and replace the session. |
| `readShare()` | Public `GET /api/shares/<id>` with no credentials, redirect rejection, and a 5 s timeout. |
| `extension/snapshot.mjs` | Snapshot `v1`: media type, version, top-level and nested fields, `limits`, the record allowlist, the 128 KiB record cap, and the canonical `https` locator. |
| `extension/adapters/https-source.mjs` | The `https` source adapter: one credential-free `GET`, the snapshot `Accept` header, HTTPS on every origin, a 5 s timeout, a 21 MiB read cap, and one validated snapshot or one adapter error. |
| `extension/adapters/file-source.mjs` | The `file` source adapter: one read-only open of one regular file under the source root, symlink resolution with a root check, a 21 MiB cap, strict UTF-8 JSON parsing, the known-kind check, and one validated snapshot or one adapter error. |
| `extension/adapters/jira-source.mjs` | The `jira` source adapter: one shell-free broker call with the locator as one argument, a 5 s broker stop, untrusted broker output validated by shape before use, snapshot `v1` content validation, the derived session id and title, and one validated snapshot or one adapter error. |
| `extension/adapters/file-destination.mjs` | The `file` destination adapter: the session id from the local session identity (or its SHA-256 digest), the rule 10 file name, validation before any write (rules 6 and 8), and one atomic replace through one temporary file (rules 19d to 19i). |
| `waitForIdle()`, `continueFromShare()` | Idle wait with a 60 s timeout, then flush, stop, and the import. |
| `importedMessage()`, `importedSource()` | Message shape for one imported record, and the source URL or share URL read from the import marker. |
| `capture()` | Walks `sessionManager.getBranch()` and queues message/summary records, plus a `tool` record synthesized from each assistant `toolCall` block and its `toolResult`. |
| `extension/records.mjs` | Maps a thinking block to the record's `thinking` field. It adds no thinking text to `text` and drops thinking signatures. |
| `flush()` | Uploads queued records/drafts in bounded batches, serialized by `sending`. |
| `put`, `status`, `startTimer`, `stop` | Queue insertion, status bar, 1.5 s flush timer, live stop. |
| `setDraft`, `pollDraft`, `disableDrafts`, `clearSubmittedDraft` | Draft lifecycle driven from the editor. |

## Data Flow

1. `session_start` resets `share`, `pending`, `toolArgs`, `live`, and draft state, then scans branch entries for the owner custom entry.
2. A command handler validates the action, confirms with the user, creates the share if needed, sets `live`, calls `capture()`, and awaits `flush()`.
3. Live Pi events (`message_*`, `tool_execution_*`, `session_tree`, `agent_settled`) call `put()` while `live` is true. The `session_tree` and `agent_settled` events also run a full branch capture, which emits tool records for the tool calls in the branch history.
4. `flush()` pulls records from `pending` until the byte/record-count budget is reached, attaches the current `pendingDraft`, and posts the batch.
5. On success it deletes only the records it sent (comparing object identity) and clears the draft if it is unchanged.
6. The 1.5 s interval re-enters `flush()`. The `sending` promise makes concurrent calls join the in-flight request.
7. `stop()` disables drafts, clears the timer, flushes, then posts `/stop`.
8. `session_shutdown` runs `stop()`, warns on failure, and clears the status bar.
9. `/share continue` reads the argument into `{kind, locator}`. The `share` kind validates `PI_SHARE_URL`, rejects a self-import, then reads the share with `readShare()`. The `url` kind needs no service URL. It canonicalizes the locator and reads one snapshot with the `https` source adapter. The `file` kind needs no service URL. It validates `PI_SHARE_FILE_ROOT`, resolves the locator to a bare file name, and reads one snapshot with the `file` source adapter. The `jira` kind needs no service URL. It validates `PI_SHARE_JIRA_SITE` and `PI_SHARE_JIRA_BROKER`, parses the ticket URL against the site origin, and reads one snapshot with the `jira` source adapter, which passes the issue key, or the issue key and the attachment name, to the broker as one argument.
9a. `/share save` validates `PI_SHARE_FILE_ROOT`, builds the snapshot with `savedRecords()`, and writes it with the `file` destination adapter. The adapter derives the file name from the Pi session id (`sessionManager.getSessionId()`), validates the whole document, then renames one temporary file onto the target. The command reports the file name, the `continue` command, and the 2,000-record import limit when the branch is larger.
10. After confirmation it waits for an idle agent when `context.isIdle()` is false, flushes and stops the current share, and replaces the session with `context.newSession()`.
11. The `setup` hook appends the import marker, then one entry per non-empty record in `records` order. It starts no agent turn. A share marker holds `{shareUrl, importedAt}`. Any other source marker holds `{sourceKind, sourceUrl, importedAt}` and no `shareUrl`.
12. `status` reads the import marker from the branch. An imported session shows `Source share:` or `Source:`. After a later publish it also shows the current viewer URL.

## Key Abstractions

- **Pending is a Map keyed by record id.** `message_update` and `message_end` for the same record overwrite each other. Only the newest body is sent.
- **Retained tool arguments are a Map keyed by tool call id.** `tool_execution_end` carries no `args`, so the end upsert reuses the ones from `start` or `update`. A branch capture seeds the map for a call that has no result yet and publishes that call as `running`.
- **Batching is bounded by serialized size.** Accumulate up to 800,000 bytes or 100 records per request. This stays under the service's 1 MiB cap.
- **Draft updates can ride with records.** A non-empty batch carries the draft in the same `/records` call. With no batch, the extension posts the draft to `/draft` while live.
- **Submissions are ordered.** `submittedText` suppresses re-publishing a buffer that has been sent but not cleared. It resets once the editor text changes.
- **Timers are unref'd** so they do not keep the Pi process alive.
- **Owner state is a Pi custom entry,** written with `pi.appendEntry(STATE, …)` and recovered from the branch, never from env.
- **The import marker is a Pi custom entry** of type `pi-share-history-import-v1` with `{shareUrl, importedAt}` for a share source, or `{sourceKind, sourceUrl, importedAt}` for another source. It is written through the new session's `SessionManager.appendCustomEntry()`, so `pi.appendEntry` does not see it and `session_start` of the replacement runs before it exists. `status` therefore reads the marker from the branch instead of from closure state.
- **Imported entries copy only the record `text`.** User and assistant records become messages with the same role. Every other kind becomes a text-only custom message. Its `customType` is the source URL, which is the canonical share URL for a share source.
- **The `https` source adapter uses `node:https`, not `fetch`.** A per-request `ca` option and the `__testTrust` seam let the tests trust the committed fixture certificate. Production passes neither, so the default trust store applies. The adapter reads with a byte cap and aborts after 5 s, so a slow or large origin fails whole. It canonicalizes its own locator, so an error names no credential, query string, or fragment. The import writes fixed provider placeholders into an assistant message, because Pi stores provider metadata with that role.
- **The `file` source adapter reads one file and writes nothing.** It rejects a locator that is not a bare file name, resolves the symbolic link, and checks the target against the real source root. It opens the file read only and reads in chunks with a byte cap, so an oversize file fails whole. A strict `TextDecoder` rejects a file that is not UTF-8. Any known `v1` kind is accepted and its `source` fields stay unchanged, so a saved `https` snapshot keeps its origin. A `file` snapshot whose `source.locator` is not the file name is an adapter error, and an unknown kind is an unsupported-adapter error that names the kind. The command rejects the `share` kind, because the import marker needs the canonical share URL. The adapter also keeps `session.id` from the file (rule 18r).
- **The `file` destination adapter writes one complete file.** The command hands it the snapshot and the raw Pi session id; the adapter normalizes the id against rule 3a (a SHA-256 hex digest otherwise), names the file `<session id>.snapshot.v1.json`, and sets `source.kind` and `source.locator`. It validates the snapshot and the rule 8 byte budgets before any write, so a limit failure writes no file and changes no existing file. The write goes through one `wx` temporary file in the root, renamed onto the target; a failure removes the temporary file. A symbolic link at the target that resolves outside the real source root is an adapter error. The adapter shares the `file` source adapter's `AdapterError`, so an error names the kind and the file name.
- **The `jira` source adapter reads through a local broker and never over the network.** It spawns the configured broker path without a shell and passes the locator (`<issue key>` or `<issue key>/<attachment name>`) as the single argument. A timer stops the broker after 5 s and a byte cap stops the read above 21 MiB. The broker result is untrusted: the adapter rejects a non-zero exit, a non-object body, a missing or mistyped field, `ok: false`, an issue key or attachment name that differs from the locator, and content that fails snapshot `v1` validation, unique record ids, or the rule 8 budgets. The adapter builds the returned snapshot from the content records: `source.kind` is `jira`, `source.locator` is the rule 4h form, `source.retrievedAt` comes from the broker, `session.id` is the SHA-256 digest of the newline-joined site origin, issue key, and attachment name, and `session.title` is `<issue key>: <attachment name>`. The session id and source from the content never survive. The command maps any adapter error to an error notification and creates no session.
- **A save touches no publish state.** `savedRecords()` mirrors `capture()` with its own map: the same allowlist builders, the same tool-call pairing, and the same branch walk, but the records never enter `pending`. Custom entries such as the owner entry and the import marker are skipped, so the file holds no credentials and no markers.
- **The import never publishes.** It writes no owner entry and calls no `/records`. `capture()` walks messages, compaction, and branch summaries only, so a later `start` or `upload` in an imported session uploads no import marker.

## Integration Points

| Consumer | Provider | Mechanism |
|---|---|---|
| Extension | `@earendil-works/pi-coding-agent` | Extension factory, typed events, `ExtensionContext.ui` (notify, confirm, status, editor text), `sessionManager`, `appendEntry`. |
| Extension | `@earendil-works/pi-coding-agent` | `ExtensionCommandContext.isIdle`, `waitForIdle`, and `newSession({ setup })` for `/share continue`. The `setup` hook receives the replacement session's `SessionManager` (`appendCustomEntry`, `appendMessage`, `appendCustomMessageEntry`). |
| Extension | `extension/records.mjs` | Pure mapping functions with no Pi imports. |
| Extension | `extension/snapshot.mjs`, `extension/adapters/https-source.mjs` | Snapshot `v1` validation and the `https` source adapter. Both are plain modules with no Pi imports. |
| Extension | `extension/adapters/file-source.mjs` | The `file` source adapter. It is a plain module with no Pi imports, and the command passes it `{root}` from `PI_SHARE_FILE_ROOT`. |
| Extension | `extension/adapters/jira-source.mjs` | The `jira` source adapter. It is a plain module with no Pi imports, and the command passes it `{broker, siteOrigin}` from `PI_SHARE_JIRA_BROKER` and `PI_SHARE_JIRA_SITE`. |
| Extension | Jira broker process | One shell-free `spawn` of the configured broker path with the locator as one argument. No HTTP request and no credential. |
| Extension | `extension/adapters/file-destination.mjs` | The `file` destination adapter. It is a plain module with no Pi imports, and `/share save` passes it `{root, sessionId}`. |
| Extension | Source file | One read-only open under the source root. No write, create, move, or delete. |
| Extension | Source origin | One credential-free `GET` with the snapshot `Accept` header. No redirect and no credential. |
| Extension | Service | `fetch` to `/api/shares`, `/records`, `/draft`, `/stop`, `/revoke` and `DELETE`. |

## Implementation Notes

- `pi.registerCommand('pishare', …)` always runs. The `share` name is registered only when the built-in is absent. Both names share one handler object.
- The dynamic import of the Pi package for `VERSION` is wrapped in `try/catch`. A failure means "assume no built-in", preserving `/share`.
- Draft revisions are `Math.max(revision + 1, Date.now())`. A restarted process cannot reuse a revision that the service has already seen.
- `disableDrafts()` forces one empty draft when it had been on or had text. The viewer then clears even if no further uploads occur.
- Record capture uses `entry.type === 'message'` plus compaction/branch-summary entries. Live execution captures tool events directly. A branch capture instead rebuilds each tool record from an assistant `toolCall` block and the `toolResult` message with the same `toolCallId`, under the same `tool:<toolCallId>` id, so history and live upserts converge.
- `content()` drops thinking blocks from `text`. `thinking()` joins the text of those blocks and caps it at 24,000 characters. `messageRecord()` sets the field only when the result is not empty, so an older share gains no empty field.
- Pi rebuilds the extension for a replacement session, so `/share continue` keeps no state across `newSession()`. The old session emits `session_shutdown`, which runs a second `stop()` against the share that the import already stopped. The request is idempotent.
- `/share continue` clears pending records after a failed final flush. The service stores only acknowledged uploads, and a cleared queue lets the `/stop` request still reach the service.
- `stop()` flushes, then posts `/stop` even when the flush throws. Rules 4 and 19 require the stop request, so a failed final flush must not leave the share live; the first failure still reaches the caller and the caller still warns.
- `waitForIdle()` races `context.waitForIdle()` against a 60 s `setTimeout`. Tests drive that timer with `node:test` mock timers, so no production knob exists for it.
