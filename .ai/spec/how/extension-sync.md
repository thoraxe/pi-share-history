# Extension Sync

`extension/index.ts` exports the Pi extension factory. All publishing state lives in closure variables created per Pi session. Module-level code is limited to pure helpers: the version check, the `/share continue` argument parser, the imported message shape, and the import marker reader.

## Module Map

| Symbol | Responsibility |
|---|---|
| `piHasBuiltInShare`, `detectPiHasBuiltInShare` | Decides whether `/share` can be registered by parsing the Pi `VERSION` export. |
| default factory | Wires events, commands, timers, and the draft poller. |
| `server()` | Validates `PI_SHARE_URL` and returns the normalized base URL. |
| `request()` | JSON `fetch` with Bearer auth, redirect rejection, and a 5 s timeout. |
| `shareIdFromArgument()` | Maps one `/share continue` argument (share id or viewer URL) to a share id, or throws the usage error. |
| `readShare()` | Public `GET /api/shares/<id>` with no credentials, redirect rejection, and a 5 s timeout. |
| `waitForIdle()`, `continueFromShare()` | Idle wait with a 60 s timeout, then flush, stop, and the import. |
| `importedMessage()`, `importedFrom()` | Message shape for one imported record, and the source share URL read from the import marker. |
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
9. `/share continue` validates the argument and `PI_SHARE_URL`, rejects a self-import, then reads the share with `readShare()`. It checks the 2,000-record limit and the non-empty `text` count before any change.
10. After confirmation it waits for an idle agent when `context.isIdle()` is false, flushes and stops the current share, and replaces the session with `context.newSession()`.
11. The `setup` hook appends the import marker, then one entry per non-empty record in `records` order. It starts no agent turn.
12. `status` reads the import marker from the branch, so an imported session shows the source share URL and, after a later publish, the current viewer URL.

## Key Abstractions

- **Pending is a Map keyed by record id.** `message_update` and `message_end` for the same record overwrite each other. Only the newest body is sent.
- **Retained tool arguments are a Map keyed by tool call id.** `tool_execution_end` carries no `args`, so the end upsert reuses the ones from `start` or `update`. A branch capture seeds the map for a call that has no result yet and publishes that call as `running`.
- **Batching is bounded by serialized size.** Accumulate up to 800,000 bytes or 100 records per request. This stays under the service's 1 MiB cap.
- **Draft updates can ride with records.** A non-empty batch carries the draft in the same `/records` call. With no batch, the extension posts the draft to `/draft` while live.
- **Submissions are ordered.** `submittedText` suppresses re-publishing a buffer that has been sent but not cleared. It resets once the editor text changes.
- **Timers are unref'd** so they do not keep the Pi process alive.
- **Owner state is a Pi custom entry,** written with `pi.appendEntry(STATE, …)` and recovered from the branch, never from env.
- **The import marker is a Pi custom entry** of type `pi-share-history-import-v1` with `{shareUrl, importedAt}`. It is written through the new session's `SessionManager.appendCustomEntry()`, so `pi.appendEntry` does not see it and `session_start` of the replacement runs before it exists. `status` therefore reads the marker from the branch instead of from closure state.
- **Imported entries copy only the record `text`.** User and assistant records become messages with the same role; every other kind becomes a text-only custom message whose `customType` is the canonical share URL. The import writes fixed provider placeholders into an assistant message, because Pi stores provider metadata with that role.
- **The import never publishes.** It writes no owner entry and calls no `/records`. `capture()` walks messages, compaction, and branch summaries only, so a later `start` or `upload` in an imported session uploads no import marker.

## Integration Points

| Consumer | Provider | Mechanism |
|---|---|---|
| Extension | `@earendil-works/pi-coding-agent` | Extension factory, typed events, `ExtensionContext.ui` (notify, confirm, status, editor text), `sessionManager`, `appendEntry`. |
| Extension | `@earendil-works/pi-coding-agent` | `ExtensionCommandContext.isIdle`, `waitForIdle`, and `newSession({ setup })` for `/share continue`. The `setup` hook receives the replacement session's `SessionManager` (`appendCustomEntry`, `appendMessage`, `appendCustomMessageEntry`). |
| Extension | `extension/records.mjs` | Pure mapping functions with no Pi imports. |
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
