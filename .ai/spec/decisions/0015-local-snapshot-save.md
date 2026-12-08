# 0015 — A publish path that saves a snapshot file locally

- **Status:** Accepted
- **Date:** 2026-12-07

## Context

The team runs the service on infrastructure that is destroyed every 30 days. A server-side backup leaves the machine with the database, so a destroyed machine loses every share. A publisher needs a copy that survives on the publisher machine.

The `file` source kind reads a snapshot from `PI_SHARE_FILE_ROOT` (`0014`). Nothing produces such a file. A Pi session is already stored locally by Pi, but that store is a Pi session file, not a snapshot. An import needs a snapshot `v1` document.

The service has no snapshot files and no export route. The snapshot contract fixes the file destination name in rule 10 and the source root in rule 4e.

## Decision

`/share save` writes the current branch as one snapshot `v1` file named `<session id>.snapshot.v1.json` under `PI_SHARE_FILE_ROOT`. The snapshot names `source.kind: file` and a locator equal to the file name, so the `file` source adapter can read it.

## Consequences

- A publisher keeps sessions across reprovisioning. The copy lives on the publisher machine, not the service machine.
- `/share continue --from file <session id>.snapshot.v1.json` rebuilds the session. The existing source adapter, the import marker, and the record checks apply without change.
- The save needs no service URL and no upload key. It works offline and while the service is gone.
- A re-save of one session replaces the same file. The publisher needs no new name and no overwrite prompt.
- The extension writes through a temporary file in the same root, then renames it. A failure writes no partial file and changes no existing file.
- The Pi session id is stable for one session, so the file name and `session.id` are stable. Rule 3d does not apply to this adapter, because the adapter does not derive the id from the locator.
- The save reads the branch at the command time. A later change does not change the file until the publisher saves again.
- An empty branch writes a valid snapshot with no records. The import rejects it with rule 39g, so nothing is imported.
- A branch of more than 10,000 records writes no file. A saved file of 2,001 to 10,000 records imports no session, because rule 39f rejects a larger record count. The save names that limit in its success report.
- Rejected: `/share save <name>` with a free path. It needs a second path grammar, a name collision decision, and a rule 10 exception.
- Rejected: `source.kind: share` for a published session. The `file` source kind rejects that kind, so the saved file could not be imported.
- Rejected: a snapshot export route in the service. The service has no owner keys for other publishers, and the extension already holds the branch.
- Rejected: an automatic save on every flush. It writes to the disk on every upload, and it saves sessions that the publisher did not ask to keep.
