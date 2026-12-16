# Share Lifecycle

The publisher drives every state transition from inside Pi through a command. The extension decides what to capture and when to flush. The service owns the stored state.

## Behavioral Rules

### Commands

1. The extension MUST register `/pishare` on all Pi versions. It MUST also register `/share` when Pi has no built-in `/share`. That means Pi versions before 1.5, or an unknown version.
2. `/share start` and `/share upload` MUST publish the current branch after explicit user confirmation. The `start` action also enables live streaming. `upload` does not.
3. `/share status` MUST show the viewer URL, live state, draft-sharing state, pending update count, and the last sync error when one exists.
4. `/share stop` MUST stop live updates, flush pending records, and tell the service the share is no longer live while keeping the transcript readable.
5. `/share revoke` MUST disable public access and keep stored data. `/share delete` MUST delete the hosted copy and clear the saved owner entry.
6. `revoke` and `delete` MUST require confirmation and MUST affect only the hosted copy, not local Pi history.
7. A bare command with no arguments MUST behave as `status`.
8. An unknown action MUST produce a usage error rather than a side effect.

### Owner state

9. After creating a share the extension MUST persist `{id, ownerKey, url, server}` as a Pi custom entry of type `pi-share-history-owner-v1`.
10. The saved owner entry MUST be excluded from uploads by the record allowlist.
11. On session start the extension MUST recover the saved entry from the current branch and MUST NOT start publishing automatically.
12. If `PI_SHARE_URL` changes to a different path on the same origin, the extension MUST migrate the saved `server` and `url` in place without resuming publishing.
13. If `PI_SHARE_URL` points at a different origin, the extension MUST NOT send saved owner credentials there. The publisher MUST create a new share.
14. A session that branches to before the owner entry MUST create a new share rather than reuse the old one.
15. If the extension cannot read the Pi version, it MUST register `/share`.

### Synchronization and failure

16. Live updates MUST be coalesced and flushed about every 1.5 seconds. The extension MUST also flush on submission and on shutdown.
17. HTTP requests from the extension MUST time out after 5 seconds and MUST NOT follow redirects.
18. Failed uploads MUST remain queued in process memory for retry. There is no durable offline queue.
19. On graceful shutdown the extension MUST try a final flush and a `stop`. If the flush fails, it MUST warn that the service stores only acknowledged uploads.
20. `status` MUST report sync errors. The Pi status bar MUST distinguish sync error, pending updates, live, and saved states.
21. Stopping, uploading without streaming, revoking, deleting, shutting down, or replacing the session MUST disable draft sharing.
22. Publishing a share MUST NOT unpublish or rewrite previously shared records.
23. The extension MUST reject a non-localhost `PI_SHARE_URL` that is not HTTPS. It MUST also reject credentials, query strings, fragments, and non-simple path prefixes.

### Import from a share

24. `/share continue` MUST accept one argument. The argument MUST be a share id that matches `[A-Za-z0-9_-]{32}`, or `<service URL>/s/<id>`. The path MUST be the service URL path followed by `/s/<id>`. The extension MUST ignore one trailing slash after the id and a `#` fragment. It MUST reject any other path, a query string, credentials, or an origin that is not the origin of the service URL. [DONE: #54]
24a. A rejected argument, a missing argument, or an extra argument MUST produce a usage error and MUST NOT create a session. [DONE: #54]
24b. If the share id equals the current share id, `/share continue` MUST report an error and MUST NOT create a session. [DONE: #54]
24c. If `PI_SHARE_URL` is not set, `/share continue` MUST report an error and MUST NOT create a session. [DONE: #54]
25. After the share read and its checks pass, and before it replaces the session, `/share continue` MUST require confirmation. If the publisher declines, it MUST NOT create a session. [DONE: #54]
25a. After confirmation, `/share continue` MUST wait until the agent is idle. The extension MUST NOT wait when the agent is already idle. If the agent is not idle after 60 seconds, `/share continue` MUST report an error and MUST NOT create a session. [DONE: #54]
25b. After the agent is idle and before it replaces the session, `/share continue` MUST flush pending records. It MUST stop the current share when one exists. If the flush fails, it MUST warn that the service stores only acknowledged uploads. [DONE: #54]
26. Before the confirmation in rule 25, `/share continue` MUST read `<service URL>/api/shares/<id>` without credentials. [DONE: #54]
27. If the share is missing, revoked, or has no non-empty record `text`, `/share continue` MUST report an error. It MUST NOT create a session. [DONE: #54]
27a. If the share read fails with a network or service error, `/share continue` MUST report an error. It MUST NOT create a session. [DONE: #54]
27b. A record is non-empty when its `text` value holds at least one non-whitespace character. [DONE: #54]
28. If the share holds more than 2,000 records, `/share continue` MUST report the record count and the 2,000-record limit. It MUST NOT create a session. [DONE: #54]
29. The extension MUST start a new local Pi session with no prior conversation. The extension MUST NOT delete or change the replaced session. [DONE: #54]
29a. If the Pi context cannot start a new session, `/share continue` MUST report an error and MUST NOT create a session. [DONE: #54]
30. The first branch entry of the imported session MUST be a Pi custom entry of type `pi-share-history-import-v1`. It MUST hold `shareUrl` and `importedAt`. `importedAt` MUST be an ISO 8601 string. [DONE: #54]
30a. `/share status` in an imported session MUST show the source share URL. After a later publish, it MUST also show the current viewer URL. [DONE: #54]
30b. `shareUrl` MUST hold the canonical share URL, without a trailing slash or fragment. [DONE: #54]
30c. The record allowlist MUST exclude the import marker from uploads. [DONE: #54]
30d. When `source.kind` is not `share`, the import marker MUST be the first branch entry of the imported session. The marker MUST be a Pi custom entry of type `pi-share-history-import-v1`. It MUST hold `sourceKind`, `sourceUrl`, and `importedAt`. It MUST NOT hold `shareUrl`. `sourceKind` MUST equal `source.kind`. `importedAt` MUST be an ISO 8601 string. [DONE: #64]
30e. `sourceUrl` MUST equal `source.locator` from the snapshot. It MUST NOT hold a credential, a query string, or a fragment. [DONE: #64]
30f. In an imported session from a non-share source, `/share status` MUST show `sourceUrl`. After a later publish it MUST also show the viewer URL. [DONE: #64]
31. Each non-empty record with kind `user` or `assistant` MUST become a message with the same role and text. The imported entries MUST keep the insertion order of the `records` array. [DONE: #54]
32. Each non-empty record with a kind other than `user` or `assistant` MUST become a text-only custom message. The extension MUST NOT create a tool call message or a tool result message. [DONE: #54]
32a. Each custom message that the import creates MUST set `customType` to the canonical share URL from rule 30b. [DONE: #54]
32b. When `source.kind` is not `share`, each imported custom message MUST set `customType` to `sourceUrl` from rule 30d. [DONE: #64]
33. The extension MUST copy the record `text` value. The extension MUST NOT copy other record fields or add image data, `thinking`, `errorMessage`, signatures, credentials, or local session paths. [DONE: #54]
33a. The extension MUST ignore the share `draft` field. [DONE: #54]
33b. The import MUST NOT start an agent turn. The agent MUST stay idle until the publisher sends the next prompt. [DONE: #54]
34. `/share continue` MUST NOT start publishing. [DONE: #54]
34a. `/share continue` MUST NOT create a share or write an owner entry. [DONE: #54]
34b. A later `start` or `upload` in an imported session MUST create a new share and a new owner key. [DONE: #54]
35. `/share continue` MUST NOT change the source share. [DONE: #54]
36. Tests MUST cover a full import, a missing share, a revoked share, an empty share, a foreign-origin argument, and a missing service URL. Tests MUST also cover a share over the 2,000-record limit, a self-import, an invalid argument, and a later publish. Tests MUST assert that the first branch entry holds the import marker with the canonical share URL and an ISO 8601 `importedAt`. Tests MUST assert that imported entries keep record order. Tests MUST assert that a later publish uploads no import marker and no `errorMessage`. Tests MUST assert that each imported custom message sets `customType` to the canonical share URL. Tests MUST assert that an imported entry holds the record text and no `thinking`, image data, signature, credential, or session path. Tests MUST assert that the extension creates no tool call message for a record of another kind. Tests MUST assert that the import does not start publishing, create a share, or write an owner entry. Tests MUST assert that the import does not start an agent turn. Tests MUST assert that the source share keeps the same record count and `updated` value. [DONE: #54]
36a. The test fake MUST provide a new-session action, a message append action, a custom-entry append action, and an idle wait. [DONE: #54]

### Import from a source URL

37. `/share continue` MUST accept an optional source selection. The form is `--from <kind> <locator>`. The kind MUST be `share`, `url`, `file`, or `jira`. [DONE: #65]
37a. When the argument starts with `--from`, the argument MUST hold exactly three tokens: `--from`, the kind, and the locator. Rules 39k and 43a define the `file` and `jira` forms instead. It MUST reject any other token count with a usage error. It MUST NOT create a session. [DONE: #65]
37b. When the argument does not start with `--from`, `/share continue` MUST use the `share` kind and the whole argument as the locator. Rules 24 and 24a apply. Rule 37d applies to that locator. [DONE: #64]
37c. `/share continue` MUST reject an unknown kind with a usage error. It MUST NOT send a request. It MUST NOT create a session. [DONE: #64]
37d. For the `share` kind, rules 24, 24a, 24b, 24c, and 25 through 36 apply to the locator token from rule 37a or rule 37b. [DONE: #64]
37e. The `url` kind MUST select the `https` source adapter. The snapshot `source.kind` MUST be `https`. When the snapshot names another kind, `/share continue` MUST report an error that names the received kind. It MUST NOT create a session. [DONE: #64]
37f. For the `url` kind, the locator MUST become the canonical form in `snapshot-contract.md` rule 4g. The extension MUST lower-case the scheme and host and MUST remove the default port before it compares or sends the locator. A rejected locator MUST produce a usage error and MUST NOT create a session. The `url` kind MUST NOT require `PI_SHARE_URL`. [DONE: #64]
37g. For the `url` kind, `/share continue` MUST read one snapshot with the `https` source adapter in `snapshot-contract.md` rules 18d to 18j. The snapshot `source.locator` MUST equal the locator in canonical form from rule 37f. A mismatch MUST be an error and MUST NOT create a session. An adapter error or a rejected snapshot MUST become an error and MUST NOT create a session. [DONE: #64]
37h. For the `url` kind, `/share continue` MUST apply rule 28 to the snapshot records. The error MUST report the record count and the 2,000-record limit. [DONE: #64]
37i. For the `url` kind, `/share continue` MUST report an error when the snapshot holds no non-empty record text. It MUST NOT create a session. Rule 27b defines a non-empty record. [DONE: #64]
37j. Except for rules 26, 27, 27a, 28, 30, 30a, 30b, 32a, 33a, 35, and 36, rules 25 through 36a apply to the `url` kind. Rules 37g and 37i replace rules 26, 27, and 27a. Rule 37h replaces rule 28. In rule 25, read "the snapshot read" for "the share read". [DONE: #64]
37k. For the `url` kind, each non-empty record with kind `user` or `assistant` MUST become a message with the same role and text. Rules 31 and 33 apply. [DONE: #64]
37l. For the `url` kind, each non-empty record with another kind MUST become a text-only custom message. Rule 32 applies. [DONE: #64]
38. Tests MUST serve a local HTTPS endpoint for the `url` kind. Tests MUST NOT use a public URL. Tests MUST cover a full import, an unknown snapshot version, a foreign media type, and a redirect. Tests MUST also cover a network failure, a non-200 status, a timeout, a non-JSON body, and an oversized body. [DONE: #64]
38a. Tests MUST cover a loopback `http` locator, a query string, a fragment, user info, and a snapshot `source.kind` that is not `https`. Tests MUST also cover the `url` kind with no `PI_SHARE_URL`, the `--from share` form, an unknown kind, a two-token argument, and a four-token argument. Tests MUST assert that a rejected locator, an unknown kind, and a wrong token count create no session and send no request. Tests MUST assert that an error creates no session. Tests MUST assert that the request holds no credential. Tests MUST assert that the request holds the snapshot media type in `Accept`. [DONE: #64]
38b. The test process MUST trust the committed certificate of the local HTTPS endpoint. [DONE: #64]
38c. Tests MUST cover an untrusted certificate, a snapshot `source.locator` that differs from the locator, and a JSON array body. Tests MUST assert that an upper-case host and a default port become the canonical locator. [DONE: #64]
38d. Tests MUST assert that the import marker is the first branch entry and holds `sourceKind`, `sourceUrl`, and an ISO 8601 `importedAt`, and no `shareUrl`. Tests MUST assert that each imported custom message sets `customType` to `sourceUrl`. [DONE: #64]
38e. Tests MUST assert that imported entries keep record order. Tests MUST assert that the import does not publish, create a share, write an owner entry, or start an agent turn. Tests MUST assert that a later publish uploads no import marker. [DONE: #64]

### Import from a local file

39. The `file` kind MUST select the `file` source adapter. The command MUST accept a snapshot with a known `source.kind` other than `share`. When the kind is `share`, the command MUST report an error that names the kind. `snapshot-contract.md` rule 4d defines the error for an unknown kind. Any error MUST NOT create a session. [DONE: #67]
39a. For the `file` kind, the locator MUST name one file. A relative locator MUST resolve against the source root. An absolute locator MUST resolve inside the source root. The resolved path MUST name a file directly in the source root. The extension MUST reject an empty locator, a locator that starts with `~`, and a locator outside the source root. A rejected locator MUST produce a usage error. It MUST NOT create a session. [DONE: #67]
39b. The `file` kind MUST NOT require `PI_SHARE_URL`. [DONE: #67]
39c. For the `file` kind, the extension MUST pass the file name of the resolved locator to the `file` source adapter. `/share continue` MUST read one snapshot with that adapter. When `source.kind` is `file`, the snapshot `source.locator` MUST equal that file name. A mismatch MUST be an error. It MUST NOT create a session. [DONE: #67]
39d. When `PI_SHARE_FILE_ROOT` is not set, is not an absolute path, or does not name a directory, the `file` kind MUST report an error. It MUST NOT create a session. [DONE: #67]
39e. An adapter error from the `file` kind MUST become an error. The error MUST name the file name and the failure reason. It MUST NOT create a session. [DONE: #67]
39f. For the `file` kind, `/share continue` MUST apply rule 28 to the snapshot records. The error MUST report the record count and the 2,000-record limit. [DONE: #67]
39g. For the `file` kind, `/share continue` MUST report an error when the snapshot holds no non-empty record text. It MUST NOT create a session. Rule 27b defines a non-empty record. [DONE: #67]
39h. Rules 25 through 36a apply to the `file` kind, except for rules 24, 26, 27, 27a, 28, 30, 30a, 30b, 32a, 33a, 35, and 36. Rule 39c replaces rule 26. Rules 39e and 39g replace rules 27 and 27a. Rule 39f replaces rule 28. In rule 25, read "the snapshot read" for "the share read". [DONE: #67]
39i. For the `file` kind, each non-empty record with kind `user` or `assistant` MUST become a message with the same role and text. Rules 31 and 33 apply. [DONE: #67]
39j. For the `file` kind, each non-empty record with another kind MUST become a text-only custom message. Rule 32 applies. [DONE: #67]
39k. For the `file` kind, the extension MUST read the locator as the remainder of the argument after `--from file`. The locator MAY hold a space. The three-token count in rule 37a does not apply to the `file` kind. [DONE: #67]
40. Tests MUST use a temporary source root. Tests MUST write snapshot files there. Tests MUST cover a full import, a missing file, an invalid JSON body, an unknown version, an oversized file, and an empty snapshot. [DONE: #67]
40a. Tests MUST assert that the source file is byte-identical after the import. Tests MUST assert that the source root holds no new file. Tests MUST assert that an error creates no session. [DONE: #67]
40b. Tests MUST cover a relative path, an absolute path inside the root, and a path that holds a space. Tests MUST cover an absolute path outside the root, a subdirectory path, an empty locator, and a home directory. Tests MUST assert that a rejected locator creates no session and reads no file. Tests MUST assert that a snapshot with the kind `https` is accepted. Tests MUST assert that the import marker holds the snapshot `source.kind` and `source.locator` for that kind. Tests MUST cover a snapshot with the kind `share`. Tests MUST assert that the error names the kind and creates no session. Tests MUST cover a `source.locator` that differs from the file name when the kind is `file`. [DONE: #67]
40c. Tests MUST cover an unset `PI_SHARE_FILE_ROOT`, a relative `PI_SHARE_FILE_ROOT`, and a symbolic link outside the source root. Tests MUST assert that a directory locator reports an error. [DONE: #67]
40d. Tests MUST assert that the import marker holds `sourceKind` `file`, `sourceUrl`, and an ISO 8601 `importedAt`, and no `shareUrl`. Tests MUST assert that each imported custom message sets `customType` to `sourceUrl`. Tests MUST assert that the import does not publish or start an agent turn. [DONE: #67]
40e. Tests MUST assert that the import writes no owner entry. Tests MUST assert that the snapshot `session.id` stays stable across two reads of one file. [DONE: #67]
40f. Tests MUST assert that an imported snapshot keeps `session.id` from the file. [DONE: #72]

### Save a local snapshot

41. `/share save` MUST write the current branch as one snapshot file under the source root. It MUST NOT publish, create a share, or write an owner entry. [DONE: #72]
41a. `/share save` MUST take no argument. An argument MUST produce a usage error and MUST write no file. [DONE: #72]
41b. When `PI_SHARE_FILE_ROOT` is not set, is not an absolute path, or does not name a directory, `/share save` MUST report an error. It MUST write no file. [DONE: #72]
41c. The file name MUST be `<session id>.snapshot.v1.json`. The snapshot `source.kind` MUST be `file` and `source.locator` MUST equal the file name. [DONE: #72]
41d. The extension MUST set `session.id` to the Pi session id. When that value does not match `snapshot-contract.md` rule 3a, it MUST use the SHA-256 hex digest of the value. The value MUST stay the same when the publisher saves the same session again. [DONE: #72]
41e. The extension MUST set `session.title` to the base name of the current Pi working directory, the literal ` — `, and an ISO 8601 timestamp. It MUST truncate the directory name to 160 characters. [DONE: #72]
41f. The save MUST build `records` with `record-format.md` rules 1, 2, and 3. `snapshot-contract.md` rule 6a applies. The save MUST add no owner key, upload key, owner entry, import marker, draft, image data, signature, or local session path. [DONE: #72]
41g. The extension MUST set `created` and `updated` from the record timestamps and `source.retrievedAt` to the save time. When `records` is empty, `created` and `updated` MUST equal `source.retrievedAt`. [DONE: #72]
41h. A snapshot that exceeds a limit in `snapshot-contract.md` rules 6 and 8 MUST produce an error. The extension MUST NOT write a partial file and MUST NOT change an existing file. [DONE: #72]
41i. A re-save MUST replace the existing file with one complete file. The save MUST create or change no other file under the source root, except one temporary file that it renames onto the target file. [DONE: #72]
41j. On success `/share save` MUST report the file name and the `continue` command for that file name. [DONE: #72]
41k. `/share save` MUST NOT require `PI_SHARE_URL` or `PI_SHARE_KEY`. [DONE: #72]
41l. `/share save` MUST read the branch at the time of the command. A later change to the session MUST NOT change the file until the publisher saves again. [DONE: #72]
41m. The save MUST emit only the `snapshot-contract.md` rule 1 fields. It MUST set `limits` to the rule 7a values. It MUST write `records` in branch order. [DONE: #72]
41n. The save MUST reject more than 10,000 records. It MUST report the record count and the `snapshot-contract.md` rule 6 limit. When the count is over 2,000, the success report MUST name that rule 39f imports at most 2,000 records. [DONE: #72]
42. Tests MUST use a temporary source root. Tests MUST cover a full save and a later import of that file. Tests MUST also cover a re-save, an unset source root, an empty branch, an oversize snapshot, and a branch over 10,000 records. [DONE: #72]
42a. Tests MUST assert the rule 1 fields, the rule 2 version, the rule 3 session, and the rule 4 source. Tests MUST assert the rule 5 timestamps, the rule 6 order, the rule 7 limits, and the rule 8 sizes. Tests MUST assert that `session.id` is the Pi session id, or its digest when rule 3a fails. Tests MUST assert that the value stays the same across two saves. [DONE: #72]
42b. Tests MUST assert that the save writes one file. Tests MUST assert that the file holds no owner key, upload key, import marker, draft, image data, signature, or local session path. Tests MUST assert that the save publishes nothing and writes no owner entry. [DONE: #72]
42c. Tests MUST assert that an error writes no file and leaves an existing file byte-identical. Tests MUST assert that a failed save leaves no temporary file. A save adapter error MUST name the kind and the file name. [DONE: #72]
42d. Tests MUST assert that the save needs no `PI_SHARE_URL` or `PI_SHARE_KEY`. Tests MUST assert that a later branch change leaves the saved file unchanged. Tests MUST cover an extra argument, a relative `PI_SHARE_FILE_ROOT`, and a file in place of the root directory. Tests MUST cover a branch over 2,000 records and MUST assert that the success report names the import limit. Tests MUST cover a Pi session id that fails rule 3a and MUST assert the digest form. Tests MUST assert that `session.title` holds the directory name and an ISO 8601 timestamp. Tests MUST assert that the success report holds the file name and the import command. Tests MUST cover a symbolic link under the root that points outside it, and MUST assert that the link target is unchanged. [DONE: #72]

### Import from Jira

43. The `jira` kind MUST select the `jira` source adapter. The snapshot `source.kind` MUST be `jira`. Any error MUST NOT create a session. [DONE: #65]
43a. For the `jira` kind, the extension MUST read the locator as the remainder of the argument after `--from jira`. The three-token count in rule 37a does not apply. [DONE: #65]
43b. The `jira` locator MUST be an HTTPS URL of the form `<site origin>/browse/<issue key>`. It MAY hold a fragment that names an attachment. The extension MUST read the fragment name as the exact text after the first `#`. It MUST NOT percent-decode it. The extension MUST reject a locator with another form, a query string, or user info. It MUST reject an issue key or a fragment name that fails `snapshot-contract.md` rule 4h. A rejected locator MUST produce a usage error. It MUST NOT create a session. [DONE: #65]
43c. The extension MUST compare the locator origin with the configured site origin. A mismatch MUST produce a usage error. It MUST NOT start the broker and MUST NOT create a session. [DONE: #65]
43d. The `jira` kind MUST NOT require `PI_SHARE_URL`. [DONE: #65]
43e. When `PI_SHARE_JIRA_SITE` is unset or is not an absolute HTTPS URL with no path, the `jira` kind MUST report an error. It MUST also reject a site URL that holds a query string, a fragment, or user info. It MUST NOT create a session. [DONE: #65]
43f. When `PI_SHARE_JIRA_BROKER` is unset or is not an absolute path, the `jira` kind MUST report an error. It MUST NOT start the broker and MUST NOT create a session. [DONE: #65]
43g. For the `jira` kind, `/share continue` MUST pass the issue key and the fragment name, when present, to the `jira` source adapter. It MUST read one snapshot with that adapter. An adapter error or a rejected snapshot MUST become an error. It MUST NOT create a session. [DONE: #65]
43h. For the `jira` kind, `/share continue` MUST apply rule 28 to the snapshot records. The error MUST report the record count and the 2,000-record limit. [DONE: #65]
43i. For the `jira` kind, `/share continue` MUST report an error when the snapshot holds no non-empty record text. It MUST NOT create a session. Rule 27b defines a non-empty record. [DONE: #65]
43j. Rules 25 through 36a apply to the `jira` kind, except for rules 24, 26, 27, 27a, 28, 30, 30a, 30b, 32a, 33a, 35, and 36. Rule 43g replaces rule 26. Rules 43g and 43i replace rules 27 and 27a. Rule 43h replaces rule 28. In rule 25, read "the snapshot read" for "the share read". [DONE: #65]
43k. For the `jira` kind, each non-empty record with kind `user` or `assistant` MUST become a message with the same role and text. Rules 31 and 33 apply. [DONE: #65]
43l. For the `jira` kind, each non-empty record with another kind MUST become a text-only custom message. Rule 32 applies. [DONE: #65]
44. Tests MUST use a fake broker script. Tests MUST NOT use a live Jira instance. Tests MUST cover a full import, a ticket with one candidate, a fragment that names an attachment, and an ambiguous ticket with several candidates. [DONE: #65]
44a. Tests MUST cover a missing ticket, a missing attachment, an authentication failure, and an oversized content body. Tests MUST also cover a ticket with no candidate attachment, an unknown snapshot version, and a content body that is not a snapshot. [DONE: #65]
44b. Tests MUST cover a missing broker path, a relative broker path, an unset `PI_SHARE_JIRA_SITE`, a non-HTTPS site URL, and a relative site URL. Tests MUST also cover a site URL that holds a path or a query string. Tests MUST cover a foreign-origin locator, a locator with a query string, a malformed issue key, and a locator with another form. Tests MUST assert that a rejected locator creates no session and starts no broker. [DONE: #65]
44c. Tests MUST cover a non-zero broker exit, output that is not JSON, output with a wrong field type, a wrong `issueKey`, and a wrong `attachmentName`. Tests MUST also cover a missing required field and a broker that does not exit. Tests MUST assert that each error creates no session. [DONE: #65]
44d. Tests MUST assert that the broker argument holds no credential. Tests MUST assert that the snapshot holds no credential in any field name or field value. Tests MUST assert that the import sends no request to the service. Tests MUST assert that the `jira` kind needs no `PI_SHARE_URL`. [DONE: #65]
44e. Tests MUST assert that the import marker holds `sourceKind` `jira`, `sourceUrl`, and an ISO 8601 `importedAt`, and no `shareUrl`. Tests MUST assert that each imported custom message sets `customType` to `sourceUrl`. Tests MUST assert that the import writes no owner entry and starts no agent turn. [DONE: #65]
44f. Tests MUST assert that `session.id` is stable across two reads of one attachment. Tests MUST assert that `session.title` holds the issue key and the attachment name. [DONE: #65]

### Push a snapshot to Jira

45. `/share push` MUST attach the current branch to a Jira ticket as one snapshot attachment. It MUST NOT publish, start live updates, create a share, or write an owner entry. [DONE: #66]
45a. `/share push` MUST take the form `push <kind> <ticket URL>`. The extension MUST read the ticket URL as the remainder of the argument after the kind token. [DONE: #66]
45b. The kind token MUST be `jira`. An unknown kind, a missing kind token, or a missing ticket URL MUST produce a usage error. The extension MUST NOT start the broker. [DONE: #66]
45c. The ticket URL MUST follow rule 43b, except that it MUST NOT hold a fragment. Rule 43c applies. A rejected locator MUST produce a usage error. The extension MUST NOT start the broker. [DONE: #66]
45d. Rules 43e and 43f apply to the push. The push MUST NOT require `PI_SHARE_URL` or `PI_SHARE_KEY`. [DONE: #66]
45e. After the checks in rules 45b, 45c, and 45d pass, `/share push` MUST require confirmation. The confirmation MUST name the issue key and the attachment name. When the publisher declines, the extension MUST NOT start the broker. [DONE: #66]
45f. The push MUST build the snapshot under rules 41d, 41e, 41f, 41g, and 41m. In those rules, read "push" for "save" and "pushes" for "saves". The push MUST read the branch at the time of the command. A later change to the session MUST NOT change the attachment. [DONE: #66]
45g. The attachment name MUST be `<session id>.snapshot.v1.json`. The snapshot `source.kind` MUST be `jira`. The snapshot `source.locator` MUST hold the issue key, a `/`, and the attachment name. [DONE: #66]
45h. A snapshot that exceeds a limit in `snapshot-contract.md` rules 6 and 8 MUST produce an error. The push MUST start no broker and MUST write no attachment. [DONE: #66]
45i. The push MUST reject more than 10,000 records. It MUST report the record count and the `snapshot-contract.md` rule 6 limit. When the count is over 2,000, the success report MUST name the rule 43h import limit. [DONE: #66]
45j. The push MUST write the snapshot through the `jira` destination adapter. The destination locator MUST follow `snapshot-contract.md` rule 4h. An adapter error MUST become an error. [DONE: #66]
45k. On success the push MUST report the issue key, the attachment name, and the `continue` command for the ticket. [DONE: #66]
45l. The push MUST NOT change the local session. [DONE: #66]
46. Tests MUST use a fake broker script. Tests MUST NOT use a live Jira instance. Tests MUST cover a full push and a later import from that ticket. [DONE: #66]
46a. Tests MUST assert that the broker receives the destination locator as one argument and the snapshot on standard input. Tests MUST assert that the broker argument and the broker input hold no credential. [DONE: #66]
46b. Tests MUST cover a repeated push to one ticket. Tests MUST assert that the ticket holds exactly one attachment with the attachment name. Tests MUST assert that the ticket keeps its other attachments. [DONE: #66]
46c. Tests MUST cover a missing ticket, a permission failure, an upload failure, and a snapshot size that the site rejects. [DONE: #66]
46d. Tests MUST cover an unknown kind, a missing kind token, a missing ticket URL, and a declined confirmation. Tests MUST assert that each case starts no broker. [DONE: #66]
46e. Tests MUST cover a locator with a fragment, a locator that fails rule 43b, and a locator that fails rule 43c. Tests MUST assert that a rejected locator starts no broker. [DONE: #66]
46f. Tests MUST cover an unset `PI_SHARE_JIRA_SITE`, a non-HTTPS site URL, and a missing or relative broker path. Tests MUST assert that each error starts no broker. [DONE: #66]
46g. Tests MUST cover a non-zero broker exit, a zero exit status with no result, and a broker that does not exit. Tests MUST also cover output that is not JSON, a wrong field type, a missing required field, a wrong `issueKey`, and a wrong `attachmentName`. [DONE: #66]
46h. Tests MUST assert that the snapshot holds no owner key, upload key, owner entry, import marker, draft, image data, signature, or local session path. Tests MUST assert that the push writes no owner entry, starts no live updates, and sends no request to the service. [DONE: #66]
46i. Tests MUST assert that a failed push leaves the local session unchanged. Tests MUST assert that the push needs no `PI_SHARE_URL` and no `PI_SHARE_KEY`. [DONE: #66]
46j. Tests MUST assert that the success report names the issue key, the attachment name, and the `continue` command. Tests MUST assert that the pushed attachment is a valid snapshot. [DONE: #66]
46k. Tests MUST cover a branch over 2,000 records, a branch over 10,000 records, and a snapshot over a rule 8 limit. Tests MUST assert that `session.id` stays the same across two pushes. Tests MUST assert that `session.title` follows rule 41e. [DONE: #66]

## Configuration Surface

- `PI_SHARE_URL` — service base URL, including the prefix. HTTPS is required except on loopback.
- `PI_SHARE_KEY` — team upload key. The extension uses it only to create a share.
- Saved owner entry fields: `id`, `ownerKey`, `url`, `server`.
- Import record limit: 2,000 records. It applies to every source kind.
- `continue` source kinds: `share` (default), `url`, `file`, and `jira`.
- `PI_SHARE_FILE_ROOT` — the source root directory for the `file` kind. It MUST be an absolute path. A relative `file` locator resolves against it. The snapshot contract defines the locator form and the read rules.
- Save filename pattern: `<session id>.snapshot.v1.json` under `PI_SHARE_FILE_ROOT`. `/share save` takes no locator.
- Snapshot HTTPS trust: tests use a committed certificate and key. The test process trusts that certificate. The certificate MUST stay valid for at least 20 years after the commit date. Production accepts only a certificate that verifies.
- `PI_SHARE_JIRA_SITE` — the Jira site URL for the `jira` source and destination kinds. It MUST be an absolute HTTPS URL that holds no path, query string, fragment, or user info. The `jira` locator origin MUST match it.
- `PI_SHARE_JIRA_BROKER` — the absolute path of the Jira broker executable or broker script. The adapter starts it for each read and each write.
- `push` destination kinds: `jira`.
- Push attachment name: `<session id>.snapshot.v1.json` on the ticket. `/share push jira` derives it from the local session identity under rule 41d.
- Idle wait: 60 seconds, overridable for tests.
- New session start: a Pi context capability. Tests supply a fake.

## Constraints

- The extension supports only the current branch's history. It does not publish other branches.
- Live status expires after 20 seconds without an upload. A stalled publisher appears offline to viewers.
- Rotating the upload key stops new shares. It does not invalidate existing owner keys.
- An imported session is a readable transcript. It is not a faithful Pi session fork. It has no system prompt, tool call structure, images, thinking, or thinking signatures.
- A Jira attachment is not a share. It does not make a session public or private. `/share push` changes no viewer access.

## Planned Changes

| Ticket | Summary |
|---|---|
| #64 | Continue from a generic HTTPS source URL with `--from share` and `--from url`. |
| #67 | Continue from a local snapshot file with `--from file`. |
| #72 | Save a local snapshot file with `/share save`. |
| #65 | Continue from a Jira attachment with `--from jira`. |
| #66 | Push a snapshot to a Jira ticket with `/share push jira`. |
| #82 | Name the broker script path form for `PI_SHARE_JIRA_BROKER`. |
