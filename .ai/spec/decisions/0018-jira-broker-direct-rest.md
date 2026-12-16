# 0018 — The reference Jira broker speaks Jira Cloud REST directly with an API token

- **Status:** Accepted
- **Date:** 2026-12-16

## Context

Issue #82 ships a reference broker so the `jira` adapters work without custom tooling. ADR 0011 keeps the credential in the broker. ADR 0010 keeps adapter code inside the extension, so the broker is a separate deliverable with its own dependency policy.

The first candidate was `acli`, the Atlassian CLI. Verification on the operator machine showed that its `jira workitem attachment` group offers only `list` and `delete`. The verified version was 1.3.42, the latest release. It has no attachment download and no attachment upload, so the round trip is impossible with acli alone. Atlassian also states a planned deprecation of acli in favor of the Teamwork Graph CLI.

The Teamwork Graph CLI covers attachment upload and download. It adds an external binary, a second sign-in store, and an output format that the broker must parse and validate.

The repository is dependency-free. ADR 0001 set that policy for the service. The broker follows the same policy.

## Decision

The reference broker talks to Jira Cloud REST v2 directly with `node:https`. It authenticates with an email address and an API token as Basic credentials. It uses no dependency outside the Node standard library.

The broker reads its configuration from one JSON file, not from environment entries. The extension spawns the broker, so publisher-set environment entries would sit in the Pi process environment. Rule 29b keeps the credential away from the adapter in spirit as well as in code.

## Consequences

- The broker needs no external CLI and no second sign-in store. The publisher creates one API token.
- A change to the Jira Cloud REST API needs only a broker change. The extension stays unchanged.
- Jira Data Center is out of scope. A Data Center broker is a separate implementation of the same broker contract.
- The broker owns the transport discipline: HTTPS only, one origin, and no redirects.
- The broker test suite serves local fake Jira Cloud response shapes. One recorded round-trip run against a real site gates a release that ships a broker change.
- Rejected: wrap `acli`. Its attachment commands are list and delete only, and Atlassian plans its deprecation.
- Rejected: wrap the Teamwork Graph CLI. It adds an external binary and a second credential store for no functional gain.
- Rejected: OAuth inside the broker. An API token needs no browser flow and no token refresh.
