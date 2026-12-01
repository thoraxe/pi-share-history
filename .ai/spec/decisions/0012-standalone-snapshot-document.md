# 0012 — Snapshot v1 is a standalone transfer document

- **Status:** Accepted
- **Date:** 2026-12-01

## Context

The service already accepts a `/records` batch envelope. That envelope needs a share id, an owner key, a `live` field, and a reachable service. Adapters also move data through a file, a Jira attachment, or a generic HTTPS URL.

A transfer format must hold a complete session, work without the service, and reject an unknown version.

## Decision

Define a standalone JSON document with a version field and the media type `application/vnd.pi-share.snapshot.v1+json`. A source adapter returns it and a destination adapter accepts it.

## Consequences

- Adapters do not need the service API. A file or a Jira attachment holds a complete transfer.
- Record bodies stay compatible with the service record allowlist.
- The format version is separate from the service API. A service change does not change `v1`.
- The format adds a fixed cost. The 20 MiB budget counts record bodies. A snapshot has a 21 MiB total cap.
- Every adapter applies the same validation rules, so a source and a destination can be built and tested independently.
- A new `source.kind` value does not change the version. A field name, type, or meaning change does.
- Rejected: reuse of the `/records` batch envelope. It needs a share, a key, and `live`, so it cannot serve a file, Jira, or HTTPS source.
- Rejected: direct adapter-to-adapter mapping. Each source would need a mapping to each destination.
- Rejected: a snapshot with no version field. A reader could not reject an unknown format.
