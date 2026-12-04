# 0013 — A generic HTTPS source fetches a snapshot with no credential

- **Status:** Accepted
- **Date:** 2026-12-03

## Context

A publisher can point `/pishare continue --from url` at any HTTPS origin that serves snapshot `v1`. That origin is outside the pishare deployment and outside the service origin. It has no pishare credential and no configured trust.

A fetch can leak a credential, follow a redirect to another origin, stall, or return a very large body. The publisher also needs a predictable error when the origin is wrong.

## Decision

The `https` source adapter sends one credential-free `GET` for snapshot `v1`, with HTTPS on every origin, including loopback. It follows no redirect, stops after 5 seconds, and stops the read at 21 MiB.

## Consequences

- A publisher needs no account, token, or configuration entry for a generic HTTPS source.
- A signed URL is not a locator, because the locator holds no query string. A source that needs a signature needs a credential entry and a later decision.
- Loopback plain HTTP is rejected for this kind. Tests serve a local HTTPS endpoint with a committed certificate.
- A redirect is an error instead of a transparent move. An origin change needs a new locator.
- A large or slow source fails with one error and no partial session. The adapter applies its own limits and fails whole.
- The adapter reports the received status code, media type, and version, so a wrong origin is easy to diagnose.
- The source origin learns the request time and the client address. It learns no pishare secret.
- A snapshot from this kind is a copy. A later change at the origin does not change an imported session.
- Rejected: reuse of the service read path in `share-lifecycle.md` rule 26. It reads a service API route, not a snapshot.
- Rejected: a shared credential for many HTTPS sources. It crosses origins.
- Rejected: automatic redirect following. It can move a request to another origin.
