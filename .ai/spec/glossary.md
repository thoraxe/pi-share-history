# Glossary

| Term | Meaning |
|---|---|
| **At rest** | No hover and no keyboard focus. |
| **Service** | The self-hosted Node process. It owns SQLite, serves the API, and serves the viewer. Do not call it the server, except in the `server/` code path. |
| **Extension** | The Pi plugin in `extension/`. It captures records and uploads them. |
| **Share** | One published Pi session. A `shares` row holds its id, title, owner hash, timestamps, live flag, and revoked flag. |
| **Share id** | The 32-character identifier of a share. It matches `[A-Za-z0-9_-]{32}`. |
| **Session id** | The stable identifier of a session in a snapshot. For a share it is the share id. For another source it is the source identity in rule 3a form, or its SHA-256 hex digest. For a saved file it is the local session identity. It matches `[A-Za-z0-9_-]{1,64}`. |
| **Local session identity** | The Pi session id that the Pi context supplies for the current session. `/share save` uses it as `session.id`, or its SHA-256 hex digest when the value does not match rule 3a. |
| **Service URL** | The normalized base URL in `PI_SHARE_URL`. It includes the path prefix. |
| **Share URL** | The viewer URL for a share. It is the service URL, `/s/`, and the share id. |
| **Pi context** | The Pi extension context. It supplies the UI, session manager, and command actions. |
| **Transcript** | The ordered records of a share, as a viewer sees them. |
| **Record** | One unit of published transcript (message, tool execution, notice, summary). The service stores each record as JSON in `records`. |
| **Record count** | The number of stored records in a share. The directory shows it for each share. |
| **Relative time** | A last-updated time shown as a distance from now, for example `2h ago`. |
| **Upload key** | The team-wide secret (`UPLOAD_KEY` / `PI_SHARE_KEY`). The service requires it to create a share. |
| **Owner key** | The per-share secret returned at creation and persisted in Pi. It authorizes writes to that share. |
| **Owner entry** | The Pi custom entry `pi-share-history-owner-v1`. It holds `{id, ownerKey, url, server}`. |
| **Live share** | A share that accepts uploads and reports live. It stays live while its last upload is less than 20 seconds old. |
| **Saved transcript** | A share that is readable but not live. |
| **Share state** | The live or saved condition of a share, shown in the header as a dot and a state word. |
| **Draft** | A preview of unsent editor text. It lives only in memory and is never persisted. |
| **Base path** | The path portion of `PUBLIC_URL` (for example `/pi-history`). All routes live under it. Also called the prefix. |
| **Record kind** | The role label of a record, such as `user`, `assistant`, `tool`, `toolResult`, `notice`, or `compaction`. |
| **Turn** | One unit of a transcript. It is one message record, or one tool group between two messages. |
| **Deep link** | A transcript URL with a `#<record-id>` fragment. On load, the viewer moves to that record. |
| **Copy-link action** | A per-turn control. It copies the deep link to that turn. |
| **Read mode** | The default transcript view. It shows prompts, replies, errors, and notices. It hides tool activity, summaries, and metadata at rest. |
| **Advanced mode** | The optional transcript view. It shows every record, including tool activity, summaries, thinking, and metadata. |
| **Thinking** | A model reasoning block. Pi records it with the assistant message. The extension publishes it in the record's `thinking` field. Read mode hides it and Advanced mode shows it. |
| **New-activity pill** | A control at the bottom of the viewport in a transcript. It appears when records that the current view mode shows arrive while the user is away from the bottom. It shows the count of those records. |
| **Tool group** | One disclosure row for consecutive `tool`, `toolResult`, and `bashExecution` records between two messages. |
| **Failure reason** | A short text that explains a failed tool step. The viewer takes it from the record `errorMessage` or `text` field and shows it in the Read-mode notice. |
| **Schema version** | An integer stored in the SQLite database. The service compares it with its own schema version at startup. |
| **Imported session** | A new local Pi session built from a public share or a snapshot. It holds text from the source records and does not publish automatically. |
| **Imported entry** | A Pi entry that the import builds from one source record. It holds the record text and no other copied record field. |
| **Source share** | The share that `/share continue` reads. |
| **Current share** | The share that the saved owner entry of the current session names. |
| **Import marker** | The Pi custom entry `pi-share-history-import-v1`. It identifies an imported session and its source. |
| **Idle agent** | An agent with no turn in progress. |
| **Custom message** | A Pi message with role `custom`. Pi sends its content to the model as a user message. |
| **Publisher** | A Pi user who runs the extension against the service. |
| **Pishare secret** | An upload key, an owner key, or a credential that a broker holds. An adapter never adds one to a snapshot. |
| **Broker output** | The source content or write result that a broker returns. The adapter validates it before it uses it. |
| **Site URL** | The configured base URL of a Jira site. The extension reads `PI_SHARE_JIRA_SITE`. The broker reads `site` in its config file. |
| **Site origin** | The scheme, host, and port of the configured Jira site URL. It holds no path. |
| **Media host** | The host that serves Jira attachment bytes on the download redirect. The default is `api.media.atlassian.com`. `PI_SHARE_JIRA_MEDIA_HOST` overrides it. Only the broker reads it. |
| **Redirect target** | The URI in the `Location` header of the content response. The broker fetches it with no credential. |
| **Issue key** | The Jira issue identifier, for example `PROJ-123`. |
| **Ticket** | A Jira issue. The words ticket and issue name the same thing. |
| **Attachment name** | The file name of a Jira attachment. |
| **Snapshot** | A versioned JSON document that holds publishable records for transfer between adapters. Snapshot `v1` is the only format. |
| **Branch order** | The order of the entries in the current Pi branch, from the first entry to the last. A saved snapshot keeps that order. |
| **Branch capture** | The record build that walks the current branch and queues the records for upload. |
| **Save** | The `/share save` action. It writes the current branch as one snapshot file under the source root and publishes nothing. |
| **Push** | The `/share push` action. It attaches the current branch as one snapshot to a Jira ticket and publishes nothing. |
| **Source adapter** | An extension module that reads a locator and returns one snapshot. |
| **Destination adapter** | An extension module that accepts one snapshot and writes it to a destination. |
| **Reader** | An adapter that reads a snapshot. A source adapter validates its output and a destination adapter validates its input. |
| **Adapter kind** | The explicit token that selects an adapter, for example `share`, `https`, `jira`, or `file`. |
| **Command binding** | The command registration that fixes an adapter kind. |
| **Media type** | The canonical JSON media type of a snapshot, `application/vnd.pi-share.snapshot.v1+json`. |
| **Locator** | The source or destination address that an adapter uses. It holds no credential. |
| **Loopback** | `localhost`, `127.0.0.1`, or `[::1]`. |
| **Credential broker** | A local CLI process that holds a credential and returns source content or a write result. The adapter never receives the credential. |
| **Jira broker** | The reference broker CLI in `broker/`. It implements the broker contract against Jira Cloud. It holds the Atlassian credential. |
| **Broker configuration** | The JSON file that holds `site`, `email`, and `token` for the Jira broker. The default path is `<user home directory>/.pi-share-history/jira-broker.json`. `PI_SHARE_JIRA_BROKER_CONFIG` overrides the path. Only the broker reads it. |
| **API token** | The Atlassian token in the broker configuration. The broker pairs it with the email address for Jira Cloud Basic authentication. |
| **Round-trip run** | One recorded push and continue against a real Jira Cloud site. The release checklist requires one run before a release that ships a broker change. |
| **Release checklist** | The committed checklist for a broker release. It requires one recorded round-trip run. |
| **Broker result** | The JSON object that a broker prints to standard output. A Jira source result holds `ok`, `issueKey`, `attachmentName`, `retrievedAt`, and `content`, or `ok` and `error`. |
| **Failure result** | A broker result that holds `ok` false and an `error` field. |
| **Broker script** | A broker path that ends in `.js` or in `.mjs`. The adapter starts it through `process.execPath` under rule 29i. |
| **Ticket URL** | The `/browse/<issue key>` URL of a Jira issue. It MAY hold a fragment that names the attachment. The fragment text is the exact attachment name. `/share continue` reads the fragment. `/share push` rejects it. |
| **Candidate attachment** | A Jira attachment whose name ends in `.snapshot.v1.json`. A ticket that names no attachment MUST hold exactly one candidate. |
| **Adapter error** | One error result from an adapter. It names the adapter kind and the locator without a credential, query string, or fragment. An unsupported-adapter error names an unknown kind. |
| **Source content** | The data that a source provides before the adapter maps it to a snapshot. |
| **Source identity** | The stable value that names a source. An `https` source uses the request URL without a credential, query string, or fragment. A `jira` or `file` source joins the named parts with a newline. |
| **Source selection** | The `--from <kind>` tokens that start a `continue` command. The tokens are `share`, `url`, `file`, and `jira`. The `url` token selects the `https` source adapter. The `file` token selects the `file` source adapter. The `jira` token selects the `jira` source adapter. |
| **Source URL** | The canonical address of a non-share source. It is `source.locator` and the `sourceUrl` field of an import marker. |
| **Source kind** | The `source.kind` value that names an adapter, for example `share`, `https`, `jira`, or `file`. |
| **Source root** | A configured directory and name that hold snapshot files. The extension configuration entry `PI_SHARE_FILE_ROOT` names it. A file locator is a bare name under it. `/share save` writes there and `/share continue --from file` reads there. |
| **Record body** | One record object serialized as JSON. The record bodies have a 20 MiB budget. |
| **Write result** | The broker output for a destination write. It holds a boolean `ok`. A Jira write result holds `ok`, `issueKey`, and `attachmentName`, or `ok` and `error`. The adapter maps it to the result in `what/snapshot-contract.md` rule 19. |
| **Viewer** | A browser that reads the directory or a transcript. It needs no authentication. |
