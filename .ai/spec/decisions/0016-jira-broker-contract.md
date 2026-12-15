# 0016 — The Jira broker resolves the attachment in one call

- **Status:** Accepted
- **Date:** 2026-12-15

## Context

Rule 29f in `what/snapshot-contract.md` passes one locator as one argument to the broker. A Jira ticket can hold several attachments. The adapter holds no Atlassian credential, so it cannot list or select attachments itself. A second broker call for a listing would break the one-argument rule.

Atlassian exposes Jira Cloud and Jira Data Center. Their REST APIs and sign-in methods differ.

## Decision

The broker resolves the attachment. The adapter passes the issue key, or the issue key and an attachment name. Without a name, the broker selects the unique attachment whose name ends in `.snapshot.v1.json`. The broker returns the attachment body and metadata as one JSON object. The adapter works with Jira Cloud and Jira Data Center because it holds no Jira endpoint and no credential.

## Consequences

- One broker call serves one read. No listing round trip exists.
- An ambiguous ticket fails in the broker and maps to a rule 26 adapter error.
- A change to the Jira REST API or the sign-in method needs only a broker change. The extension stays unchanged.
- The candidate name rule makes the form without a fragment deterministic.
- Rejected: a second broker call for an attachment listing. It breaks rule 29f.
- Rejected: attachment selection inside the adapter. It needs a credential.
- Rejected: support for only Cloud or only Data Center. The adapter holds no endpoint knowledge.
