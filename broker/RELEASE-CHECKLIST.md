# Jira broker release checklist

A release that ships a broker change (`broker/`) requires one round-trip run
against a real Jira Cloud site before the release goes out. The broker test
suite is hermetic and never reaches a live site, so this run is the release
verification of the real transport.

## Checklist

Run every step against a Jira Cloud site that holds no sensitive data. Use a
test project and a test ticket.

1. `npm test` passes with the broker change.
2. Set `PI_SHARE_JIRA_SITE` and `PI_SHARE_JIRA_BROKER`, and create the broker
   config file per [README.md](README.md).
3. Start Pi and run `/share push jira <site origin>/browse/<issue key>`. Confirm
   that the push reports the issue key, the attachment name, and the `continue`
   command.
4. Verify in Jira that the ticket holds exactly one attachment named
   `<session id>.snapshot.v1.json`.
5. Run the push again. Verify that the ticket still holds exactly one
   attachment with that name and keeps its other attachments.
6. Run `/share continue --from jira <site origin>/browse/<issue key>` from
   another session. Confirm the prompt, and verify that the new local session
   holds the pushed records.
7. Record the run in the table below.

A person must perform the run or observe it. The record names the site, the
issue key, the date, and the outcome. The record lives in this file, in the
repository.

## Round-trip run record

| Site | Issue key | Date | Broker commit | Outcome |
| --- | --- | --- | --- | --- |
| — | — | — | — | No run recorded yet. |
