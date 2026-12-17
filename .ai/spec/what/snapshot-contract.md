# Snapshot Contract

A snapshot is a versioned JSON document that holds publishable records. A source adapter produces a snapshot. A destination adapter consumes a snapshot. The extension carries every adapter as a built-in module. This file defines snapshot `v1` and the adapter boundary.

## Behavioral Rules

### Snapshot format

1. A source adapter MUST emit only these snapshot fields: `version`, `session`, `source`, `created`, `updated`, `records`, and `limits`. [DONE: #63]
2. `version` MUST be the integer `1`. [DONE: #63]
3. `session` MUST be an object with `id` and `title`. [DONE: #63]
3a. `session.id` MUST match `[A-Za-z0-9_-]{1,64}`. [DONE: #63]
3b. `session.title` MUST be a string of at most 200 characters. [DONE: #63]
3c. When the source is a share, `session.id` MUST equal the share id and `session.title` MUST equal the share title. [PLANNED: #63]
3d. For a source other than a share, the source adapter MUST derive `session.id` from the source identity. When that value does not match rule 3a, the adapter MUST use its SHA-256 hex digest. The value MUST be stable across retrievals. For an `https` source, the source identity is the request URL without a credential, query string, or fragment. `session.id` is not a secret. [PLANNED: #63]
3e. For a source other than a share, the source adapter MUST derive `session.title` from the source. It MUST truncate the title to 200 characters. [PLANNED: #63]
3f. For a `jira` source, the source identity is the configured site origin, the issue key, and the attachment name. For a `file` source, the source identity is the configured source root name and the file name. Join the parts with a newline in the listed order. The digest is over the UTF-8 bytes of that string. [PLANNED: #63]
4. `source` MUST be an object with `kind`, `locator`, and `retrievedAt`. [DONE: #63]
4a. A source adapter MUST set `source.kind` to one of `share`, `https`, `jira`, or `file`. `v1` defines these four kinds. A later ticket adds a kind to this list and does not change `version`. [PLANNED: #63]
4b. `source.locator` MUST identify the source content. It MUST NOT contain a credential, a query string, or a fragment. A signature is a credential. The adapter MAY add query parameters to a request. It MUST NOT store them in the locator. [DONE: #63]
4c. `source.retrievedAt`, `created`, and `updated` MUST be ISO 8601 strings in UTC with a `Z` suffix. [DONE: #63]
4d. When `version` is `1`, a reader MUST treat an unknown `source.kind` value as an unsupported-adapter error. It MUST NOT report a version error. The error MUST name the kind. [DONE: #63]
4e. For a `file` source, `source.locator` MUST be a file name with no directory, relative to a configured source root. It MUST NOT contain `/` or `\`, an absolute path, or a home directory. It MUST NOT be `.` or `..`. [DONE: #63]
4f. For a `share` source and destination, the locator is the share id. [PLANNED: #63]
4g. For an `https` source, `source.locator` MUST be the request URL in canonical form. The canonical form is an absolute URL with a host and the `https` scheme. It holds a lower-case scheme and host, and no default port. It MUST NOT hold user info, a query string, or a fragment. [DONE: #64]
4h. For a `jira` source, `source.locator` MUST hold the issue key, a `/`, and the attachment name. The issue key MUST match `[A-Z][A-Z0-9]+-[0-9]+`. The attachment name MUST be a bare file name. It MUST NOT contain `/` or `\`. It MUST NOT be `.` or `..`. [DONE: #65]
5. `created` MUST be the ISO 8601 form of the earliest record `timestamp`. `updated` MUST be the ISO 8601 form of the latest record `timestamp`. `updated` MUST NOT copy the service `updated` value. [DONE: #63]
5a. When `records` is empty, `created` and `updated` MUST both equal `source.retrievedAt`. [DONE: #63]
6. `records` MUST be an array of 0 to 10,000 record objects in transcript order. For a share, transcript order MUST be the order the service stores records. [DONE: #63]
6a. Every record MUST follow `record-format.md` rules 1 and 2. A record `timestamp` MUST be a number of milliseconds since the Unix epoch. A source adapter MUST truncate `text` and `thinking` to 24,000 characters before the rule 3 marker. [DONE: #63]
6b. Every record `id` MUST be unique in the snapshot. [PLANNED: #63]
6c. A source adapter MUST report an adapter error when the source content exceeds a snapshot limit or the rule 8 size limits. It MUST NOT return a partial snapshot. [DONE: #63]
7. `limits` MUST be an object with `maxRecords`, `maxRecordBytes`, and `maxBytes`. [DONE: #63]
7a. A source adapter MUST set `maxRecords` to `10000`, `maxRecordBytes` to `131072`, and `maxBytes` to `20971520`. [DONE: #63]
8. A snapshot MUST serialize to at most 21 MiB. The record bodies MUST serialize to at most 20 MiB. Each record MUST serialize to at most 128 KiB. [DONE: #63]

### Content and version

9. The canonical media type of a snapshot MUST be `application/vnd.pi-share.snapshot.v1+json`. [DONE: #63]
9a. An `https` source MUST reject a response with another media type. An `https` destination MUST send the snapshot media type. An adapter MUST compare the type and subtype and MUST ignore media-type parameters. [PLANNED: #63]
10. A destination adapter that stores a snapshot as a named file MUST use `<session id>.snapshot.v1.json`. [DONE: #63]
11. A reader MUST reject a snapshot whose `version` is not `1`. The error MUST name the received version and the supported version. [DONE: #63]
12. A reader MUST reject a snapshot with a missing required top-level field or a wrong top-level field type. The error MUST name the field. [DONE: #63]
12a. A reader MUST reject a missing nested field or a wrong nested field type. The error MUST name the field. [DONE: #63]
13. A reader MUST ignore an unknown top-level field. [DONE: #63]
14. A reader MUST reject a `limits` object with a missing field or a wrong type. It MUST apply its own limits. It MUST NOT trust the `limits` values for enforcement. [DONE: #63]
15. A source adapter MUST NOT put an owner key, an upload key, an owner entry, an import marker, or a draft in a snapshot. [DONE: #63]
15a. A source adapter MUST NOT put a local session path, image data, a provider signature, or a provider payload in a snapshot. [DONE: #63]
16. A snapshot MUST NOT contain a record field outside the record allowlist in `record-format.md` rules 1 and 2. [DONE: #63]
16a. A source adapter MUST drop every record field outside the record allowlist. A reader MUST reject a record field outside the record allowlist. The error MUST name the field. [DONE: #63]
17. A change to a `v1` field name, a field type, or a field meaning MUST change `version`. Adding a record field MUST change `version`. [DONE: #63]
17a. Adding a `source.kind` value MUST NOT change `version`. [DONE: #63]

### Adapter boundary

18. A source adapter MUST accept a locator and an optional source credential. It MUST return one validated snapshot or one error. [PLANNED: #63]
18a. A source adapter MUST NOT write to the source, create a share, write an owner entry, or start publishing. [DONE: #63]
18b. A `share` source adapter MUST report an adapter error when the share is missing or revoked. It MUST NOT return a snapshot for a missing share. The error MUST name the locator. [PLANNED: #63]
18c. The `share` source adapter MUST perform the read in `share-lifecycle.md` rule 26. It MUST send no credential. [PLANNED: #63]
18d. The `https` source adapter MUST send one `GET` request to the locator. It MUST send no credential. It MUST send `application/vnd.pi-share.snapshot.v1+json` in the `Accept` header. [DONE: #64]
18e. The `https` source adapter MUST use the `https` scheme for every request, including a loopback request. [DONE: #64]
18f. The `https` source adapter MUST treat a response other than `200` as an adapter error. The error MUST name the status code. [DONE: #64]
18g. The `https` source adapter MUST stop the read when the response body exceeds 21 MiB. It MUST report an adapter error. It MUST NOT return a partial snapshot. [DONE: #64]
18h. The `https` source adapter MUST stop the request after 5 seconds. A timeout MUST be an adapter error. [DONE: #64]
18i. The `https` source adapter MUST parse the body as JSON. A body that is not JSON, or is not an object, MUST be an adapter error. [DONE: #64]
18j. The `https` source adapter MUST treat a request with no response as an adapter error. It MUST treat a certificate that does not verify as an adapter error. [DONE: #64]
18k. A `file` source adapter MUST read one file under the source root. It MUST NOT read a file outside the source root. [DONE: #67]
18l. The `file` source adapter MUST resolve a symbolic link before the read. A link target outside the source root MUST be an adapter error. [DONE: #67]
18m. The `file` source adapter MUST require a regular file. A missing file, a directory, or another file type MUST be an adapter error. The error MUST name the locator. A file that the adapter cannot read MUST be an adapter error. [DONE: #67]
18n. The `file` source adapter MUST NOT write to the source file. It MUST NOT create, move, or delete a file under the source root. [DONE: #67]
18o. The `file` source adapter MUST stop the read when the file exceeds 21 MiB. It MUST report an adapter error. It MUST NOT return a partial snapshot. [DONE: #67]
18p. The `file` source adapter MUST parse the file as UTF-8 JSON. A file that is not UTF-8, not JSON, or not an object MUST be an adapter error. [DONE: #67]
18q. The `file` source adapter MUST accept a snapshot with a known `source.kind`. It MUST keep `source.kind`, `source.locator`, and `source.retrievedAt` from the file. When `source.kind` is `file`, it MUST reject a `source.locator` that is not the file name. [DONE: #67]
18r. The `file` source adapter MUST keep `session.id` from the file. Rule 3d does not apply to this adapter. [DONE: #72]
18s. The `jira` source adapter MUST read through the credential broker in rules 29 to 30. It MUST NOT send an HTTP request to Jira. It MUST send no credential. [DONE: #65]
18t. The `jira` source adapter MUST accept a locator that holds the issue key, or the rule 4h form. It MUST pass that locator to the broker as the one argument of rule 29f. [DONE: #65]
18u. The `jira` broker MUST resolve the attachment. When the locator names an attachment, the broker MUST read that attachment. When the locator holds only the issue key, the broker MUST select the unique candidate attachment. It MUST report an error when the ticket holds no candidate or more than one candidate. It MUST also report an error for a missing ticket, a missing attachment, or an authentication failure. [DONE: #65]
18v. The `jira` broker MUST print one JSON object to standard output. On success, the object MUST hold `ok` true, `issueKey`, `attachmentName`, `retrievedAt`, and `content`. On failure, it MUST hold `ok` false and `error`. `content` MUST be the attachment body as one JSON object. `retrievedAt` MUST follow rule 4c. [DONE: #65]
18w. The `jira` source adapter MUST treat the broker result as untrusted under rule 30. It MUST reject a result that is not one JSON object, that holds a missing required field, or that holds a wrong field type. It MUST reject a broker exit status other than zero. It MUST reject a result with `ok` false. Each rejection MUST become the adapter error of rule 26. [DONE: #65]
18x. The `jira` source adapter MUST reject a broker result whose `issueKey` differs from the locator issue key. When the locator names an attachment, it MUST reject an `attachmentName` that differs from that name. The `attachmentName` MUST satisfy rule 4h. [DONE: #65]
18y. The `jira` source adapter MUST validate `content` as a snapshot under rules 6, 6a, 6b, 8, and 11 to 16a. It MUST reject content that exceeds a limit. It MUST NOT return a partial snapshot. It MUST build the returned snapshot from the content records. It MUST set `source.kind` to `jira` and `source.locator` to the rule 4h form. It MUST set `source.retrievedAt` from the broker result. [DONE: #65]
18z. The `jira` source adapter MUST derive `session.id` under rules 3d and 3f. For the rule 3f identity, it MUST use the configured site origin. It MUST NOT keep `session.id` from the content. It MUST set `session.title` to the issue key, a colon, a space, and the attachment name. It MUST apply rules 3e, 5, 5a, and 7a. [DONE: #65]
19. A destination adapter MUST accept a destination locator, one snapshot, and an optional destination credential. It MUST return one result or one error. The result MUST hold `locator` and the boolean `ok`. For the service, the destination locator is the share id and the destination credential is the share owner key. [PLANNED: #63]
19a. A destination adapter MUST NOT change a snapshot record field. [PLANNED: #63]
19b. A destination adapter that writes through the service API MUST keep each request body at or below 1 MiB, including the JSON envelope. It MUST send at most 200 records in a request. It MUST send `live: false` unless the publisher asked for a live share. [PLANNED: #63]
19c. A destination adapter MUST report an adapter error when the saved owner entry holds no key for the share id. [PLANNED: #63]
19d. A `file` destination adapter MUST write one snapshot to one file under the source root. The file name MUST be `<session id>.snapshot.v1.json`. The file name is the destination locator. The publisher passes no locator and no destination credential. The rule 19 result `locator` is the file name. A rule 26 error names the kind `file` and the file name. [DONE: #72]
19e. The adapter MUST write one complete file and MUST NOT write a partial file. It MUST replace an existing file with the same name. It MUST create or change no other file under the root, except one temporary file that it renames onto the target file. It MUST remove that temporary file when the write fails. [DONE: #72]
19f. The `file` destination adapter MUST set `source.kind` to `file` and `source.locator` to the file name. It MUST set `session.id` from the local session identity. When that value does not match rule 3a, the adapter MUST use its SHA-256 hex digest. The value MUST be stable across saves of one session. Rule 3d does not apply to this adapter. [DONE: #72]
19g. The `file` destination adapter MUST write inside the source root. It MUST NOT write through a symbolic link that leaves the root. [DONE: #72]
19h. The `file` destination adapter MUST validate the snapshot before it writes. A snapshot that exceeds a limit in rules 6 and 8 MUST be an adapter error. The adapter MUST write no file. Rule 26 applies to the error. [DONE: #72]
19i. A `file` destination adapter MUST NOT write a credential, an owner key, or an upload key to the file. It MUST NOT write an owner entry, an import marker, or a draft. Rules 15 and 16 apply. [DONE: #72]
19j. The `jira` destination adapter MUST write through the credential broker in rules 29 to 30. It MUST NOT send an HTTP request to Jira. It MUST send no credential. [DONE: #66]
19k. The `jira` destination adapter MUST accept the rule 4h form as the destination locator. The attachment name MUST equal the rule 10 file name of the snapshot `session.id`. The publisher passes no destination credential. [DONE: #66]
19l. The `jira` destination adapter MUST start the broker under rule 29f. It MUST pass the destination locator as the one argument. It MUST pass the snapshot as JSON on standard input under rule 29g. [DONE: #66]
19m. The `jira` broker MUST upload the snapshot as one attachment with the attachment name from the locator. It MUST NOT split the snapshot. [DONE: #66]
19n. The `jira` broker MUST delete an existing attachment with the same name on that ticket before it uploads the new snapshot. After a successful write, the ticket MUST hold exactly one attachment with that name. [DONE: #66]
19o. The `jira` broker MUST report an error for a missing ticket, a permission failure, an upload failure, or a snapshot size that the site rejects. [DONE: #66]
19p. The `jira` broker MUST print one JSON object to standard output. On success, the object MUST hold `ok` true, `issueKey`, and `attachmentName`. On failure, it MUST hold `ok` false and `error`. [DONE: #66]
19q. The `jira` destination adapter MUST treat the broker result as untrusted under rule 30. It MUST reject a result that is not one JSON object, that holds a missing required field, or that holds a wrong field type. It MUST reject a broker exit status other than zero. It MUST reject a result with `ok` false. Each rejection MUST become the adapter error of rule 26. [DONE: #66]
19r. The `jira` destination adapter MUST reject a broker result whose `issueKey` differs from the locator issue key. It MUST reject an `attachmentName` that differs from the locator attachment name. [DONE: #66]
19s. The `jira` destination adapter MUST validate the snapshot before it starts the broker. Rules 25, 6, 6a, 6b, 8, and 11 to 16a apply. A snapshot that exceeds a limit MUST be an adapter error. [DONE: #66]
19t. The `jira` destination adapter MUST set `source.kind` to `jira` and `source.locator` to the destination locator. It MUST NOT change another snapshot field. Rule 19a applies. [DONE: #66]
20. The extension MUST select an adapter from an explicit adapter kind. It MUST NOT infer the adapter from a URL scheme, host name, or path shape. `share-lifecycle.md` rule 37 defines the kind token and the grammar. [DONE: #63]
20a. When a command serves more than one adapter kind, its input MUST hold the kind as a separate token or field. The command grammar defines the kind token. When the command defines a default kind, the input MAY omit the kind token. A command that rule 20 fixes to one adapter kind gets the kind from its command binding. The input holds no kind. The extension MUST NOT read the kind from the locator. [DONE: #63]
20b. The `/share continue` command serves the `share`, `https`, `file`, and `jira` source adapters. Its kind tokens are `share`, `url`, `file`, and `jira`. `share-lifecycle.md` rule 37 defines the grammar and the default. [DONE: #65]
20c. The `/share save` command serves the `file` destination adapter. Its input holds no destination kind. [DONE: #72]
20d. The `/share push` command serves the destination adapter kinds through a kind token. `v1` defines the kind token `jira`. `share-lifecycle.md` rules 45a and 45b define the grammar. A later ticket adds a kind token to this command. [DONE: #66]
21. The extension MUST reject an unknown adapter kind before it sends a network request or reads a file. [DONE: #63]
22. A source credential MUST apply only to the source origin. A destination credential MUST apply only to the destination origin. An adapter MUST NOT use the team upload key. [PLANNED: #63]
23. An adapter MUST NOT send a credential to an origin other than the origin that owns the credential. It MUST NOT send a credential over plain HTTP, except to `localhost`, `127.0.0.1`, or `[::1]`. [PLANNED: #63]
23a. An adapter MUST use HTTPS for a source or destination origin that is not loopback. [DONE: #63]
24. An adapter MUST NOT follow a redirect. A redirect response MUST be an adapter error that follows rule 26. [DONE: #63]
25. A destination adapter MUST validate a snapshot before it consumes it. [DONE: #63]
25a. A source adapter MUST validate the snapshot it returns. [DONE: #63]
26. An adapter error MUST name the adapter kind and the locator, without a credential, query string, or fragment. The error MUST NOT contain a credential. For an unsupported source kind, the error MUST name the received value in place of the adapter kind. [DONE: #63]
27. An adapter MUST ship inside the extension package. The extension MUST NOT load adapter code from a remote origin at runtime. [DONE: #63]
28. Every adapter MUST use snapshot `v1`. A source adapter and a destination adapter MUST work together without an adapter-specific field. [DONE: #63]

### Credential broker

29. The `jira` source and destination adapters MUST use a local process broker. Another adapter MAY use a broker instead of a source credential or a destination credential. The broker MUST apply rules 23, 23a, and 24 to its own requests. The broker's test suite covers those rules. The broker does not ship inside the extension package, and it returns broker output, not a snapshot. [DONE: #63]
29a. The broker MUST run on the publisher machine. The broker MUST hold its own credential. [DONE: #63]
29b. The adapter MUST NOT receive the broker credential. [DONE: #63]
29c. An adapter MUST NOT implement an interactive login or OAuth flow. [DONE: #63]
29d. The broker MUST return source content or a write result. A source adapter MUST map broker output to snapshot `v1`. [DONE: #63]
29e. A missing or unauthenticated broker MUST be an adapter error. The adapter MUST NOT prompt for a credential. [DONE: #63]
29f. The adapter MUST start the broker without a shell. It MUST pass the locator as one argument. It MUST take the broker path from configuration. The adapter MUST stop the broker after 5 seconds and MUST report an adapter error. [DONE: #63]
29g. A destination adapter MUST pass the snapshot to the broker as JSON on standard input. The broker MUST return one write result or one error. The write result MUST hold a boolean `ok`. The adapter MUST map the write result to the rule 19 result. A zero exit status without a result MUST be an adapter error. A broker error MUST become the adapter error in rule 26. [DONE: #63]
29h. For the `jira` source and destination adapters, the broker stop in rule 29f is 60 seconds, not 5 seconds. The stop applies to the source read and to the destination write. [DONE: #82]
29i. When the broker path ends in `.js` or in `.mjs`, the adapter MUST start the broker through `process.execPath`. `process.execPath` is the Node executable that runs the extension. The arguments MUST be the broker path and the locator. The locator stays the one argument of rule 29f. [DONE: #82]
29j. For a source read, the adapter MUST give the broker an empty standard input. [DONE: #82]
29k. Rule 24 does not apply to the `jira` broker download redirect. `jira-broker.md` rules 11b to 11d define that redirect. The `jira` broker follows no other redirect. [PLANNED: #86]
30. The adapter MUST treat broker output as untrusted. It MUST validate the shape of broker output before it maps the output to a snapshot or a result. [DONE: #63]
31. Tests MUST cover each adapter kind, a version mismatch, and a record field outside the allowlist. Tests MUST cover an unknown top-level field, an unknown kind, and a missing broker. Tests MUST assert that a snapshot holds no configured source credential or destination credential in any field name or field value. [PLANNED: #63]
31a. Tests MUST cover a redirect, a foreign origin, and plain HTTP to a non-loopback origin. Tests MUST assert that an unknown kind causes no request and no file read. Tests MUST assert that malformed broker output becomes an adapter error. Tests MUST assert that a source adapter fails on an oversize source with no partial snapshot. Tests MUST assert that a reader applies its own limits and names both versions. [PLANNED: #63]
31b. Tests MUST cover an empty snapshot, the `created` and `updated` derivation, the filename form, and a wrong `limits` type. Tests MUST cover the ISO 8601 `Z` form, unique record ids, and a stable derived `session.id`. Tests MUST assert that an adapter does not receive the broker credential. Tests MUST cover a zero exit status without a broker result and the rule 19b batch split. [PLANNED: #63]
31c. Tests MUST assert that a snapshot holds no owner key, upload key, owner entry, import marker, or draft. Tests MUST assert that a snapshot holds no local session path, image data, signature, or provider payload. [PLANNED: #63]
31d. Tests MUST cover a broker path that ends in `.js` or in `.mjs`. They MUST assert that the adapter starts the broker through `process.execPath`. [DONE: #82]
31e. Tests MUST assert that a source read gives the broker an empty standard input. [DONE: #82]

## Configuration Surface

- Snapshot version: `1`.
- Media type: `application/vnd.pi-share.snapshot.v1+json`.
- Filename pattern: `<session id>.snapshot.v1.json`.
- Snapshot limit: 21 MiB total, with 20 MiB of record bodies. An `https` source stops the read at 21 MiB.
- `https` source request: one `GET`, no credential, a 5-second timeout, and no redirect.
- Record limit: 128 KiB per record and 10,000 records per snapshot. `maxBytes` is the record-body budget, not the snapshot size.
- Adapter kinds in `v1`: `share`, `https`, `jira`, `file`.
- Adapter selection: rule 20a governs the kind token. `share-lifecycle.md` rule 37 defines the `continue` multi-kind syntax.
- Adapter modules: inside the extension package. A source adapter and a destination adapter apply the same validation rules.
- Credentials: at most one source credential and one destination credential for each adapter, and no more than one of each for each origin. A static credential comes from extension configuration. The share destination credential is the per-share owner key in the saved owner entry.
- Share destination: the destination locator is the share id and the credential is the per-share owner key. It applies only to the service origin.
- File source root: the extension configuration entry `PI_SHARE_FILE_ROOT` holds an absolute directory path. The source root name is the configured value. A `file` locator is a bare file name directly under the source root. The `/share continue` command resolves a publisher path to that name.
- `file` source read: one read of one regular file, no write, a 21 MiB cap, and UTF-8 JSON.
- `file` destination write: one complete file named `<session id>.snapshot.v1.json` under the source root. The write adds no partial file and changes no other file, except one temporary file that it renames onto the target file. The write uses the source root `PI_SHARE_FILE_ROOT`.
- Source locator form: rule 20 and `share-lifecycle.md` rule 24 define `share`. Rule 4e defines `file`. Rule 4g defines `https`. Rule 4h defines `jira`.
- Destination locator form: rule 19 defines `share`. Rule 19d defines `file`. Rule 19k defines `jira`.
- Destination kinds in `v1`: `share`, `file`, and `jira`. The extension rejects a destination kind that no adapter provides.
- Configuration entry names: the adapter ticket defines each name.
- Credential broker: a local CLI process. The broker owns its credential. The adapter starts it without a shell. A broker path that ends in `.js` or in `.mjs` starts through `process.execPath` under rule 29i. A source read gives the broker an empty standard input under rule 29j.
- Jira source read: one broker call with one argument, a 60-second broker stop under rule 29h, and no credential from the adapter. `PI_SHARE_JIRA_SITE` holds the site URL and holds no path, query string, fragment, or user info. `PI_SHARE_JIRA_BROKER` holds the broker path.
- Jira destination write: one broker call with one argument and the snapshot on standard input. The broker stop is 60 seconds under rule 29h. The adapter sends no credential. The broker uploads one attachment and replaces an existing attachment with the same name.

## Constraints

- A snapshot is a transfer document. It is not a restorable Pi session export and not a publication.
- An adapter adds no pishare secret to a snapshot. A reader needs no pishare credential.
- The service API does not change. An adapter adds no service endpoint.
- A destination adapter does not decide whether the source is public or private.
- A snapshot is a copy. A later change to the source does not change a stored snapshot.
- A brokered adapter adds no pishare secret and no service endpoint. Broker availability is a publisher prerequisite.
- The extension live upload loop keeps the batching in `record-format.md` rule 13. Rule 19b governs a destination adapter.
- A short session yields an empty snapshot. A missing or revoked share yields an adapter error, not an empty snapshot.
- A share destination requires an existing share. This contract does not create shares.

## Planned Changes

| Ticket | Summary |
|---|---|
| #63 | Add canonical snapshot `v1`, the adapter boundary, and the credential broker boundary. |
| #64 | Add the `https` source locator and the `https` source transport rules. |
| #67 | Add the `file` source root and the `file` source transport rules. |
| #72 | Add the `file` destination write and the `/share save` command. |
| #65 | Add the `jira` source locator, the `jira` broker contract, and the `jira` source transport rules. |
| #66 | Add the `jira` destination write, the `/share push` command, and the `jira` broker write contract. |
| #82 | Raise the `jira` broker stop to 60 seconds and start a broker script through the Node executable. |
| #86 | Permit the `jira` broker download redirect to the Atlassian media host. |

The contract ships in #63. Adapter tickets #64 through #72 implement it and close these markers as `[DONE]`.
