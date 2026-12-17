# 0019 — The Jira broker download follows at most one redirect pinned to the Atlassian media host

- **Status:** Accepted
- **Date:** 2026-12-17

## Context

ADR 0018 gave the broker the transport discipline "HTTPS only, one origin, and no redirects". A live run against Jira Cloud on 2026-12-17 falsified the no-redirect part for the download.

Jira Cloud serves the attachment `content` endpoint with `303 See Other`. The `Location` target is a signed HTTPS URL on `api.media.atlassian.com`. The target returns the attachment bytes with no credential. The Basic credential does not work there and must not be sent.

The redirect is under the broker's control, so an open redirect on Jira could otherwise point the download anywhere. The snapshot is validated JSON, but a wrong host could serve crafted records.

## Decision

The broker performs the content request with the Basic credential, does not follow a redirect automatically, and follows at most one redirect. The redirect target must use HTTPS and must hold the host `api.media.atlassian.com`. The broker sends no credential to the redirect target.

This decision narrows the no-redirect consequence of ADR 0018. Every other broker request still follows no redirect.

## Consequences

- The credential never leaves the site origin. The signed media URL authorizes the byte download.
- A second redirect, a foreign host, or a plain HTTP target fails the read.
- The pin uses the exact host. A looser pattern such as any `.atlassian.com` subdomain is unverified and unnecessary.
- The broker test suite cannot resolve `api.media.atlassian.com` locally. The suite sets `PI_SHARE_JIRA_MEDIA_HOST` to point the media host at a fake media endpoint. This entry is a test hook, not publisher configuration. It carries no credential.
- The rule 24 ban on redirects stays in force for every adapter and for every other broker request.
