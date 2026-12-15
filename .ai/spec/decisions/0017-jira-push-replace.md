# 0017 — A repeated Jira push replaces the same-name attachment

- **Status:** Accepted
- **Date:** 2026-12-15

## Context

Jira permits several attachments with the same name on one ticket. The push writes under the deterministic name `<session id>.snapshot.v1.json` from rule 10 of `what/snapshot-contract.md`.

Rule 18u requires a unique candidate attachment when a ticket names no attachment. A push that always creates a new attachment makes the ticket ambiguous for `/share continue --from jira` after the second push.

The adapter holds no Atlassian credential, so only the broker can list, delete, or upload attachments.

## Decision

The broker replaces. A push deletes an existing attachment with the same name on the target ticket, then uploads the new snapshot as one attachment. After a successful write, the ticket holds exactly one attachment with that name. The order of the delete and the upload is a broker concern. Other attachments on the ticket stay unchanged.

## Consequences

- The unique-candidate property of rule 18u survives any number of pushes.
- One session maps to one attachment name per ticket. A repeated push refreshes that attachment.
- A failed replace can leave the ticket without the old attachment. The broker reports the failure and the push reports an adapter error.
- A delete needs the broker credential, so the replace lives in the broker and not in the adapter.
- Rejected: create-only pushes. They break `/share continue --from jira` after the second push.
- Rejected: numbered or time-stamped attachment names. They break the deterministic name in rule 10 and the candidate rule.
- Rejected: an adapter-side delete before the upload. The adapter holds no credential.
