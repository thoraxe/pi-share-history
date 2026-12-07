# 0014 — A file source reads one file under a configured source root

- **Status:** Accepted
- **Date:** 2026-12-04

## Context

A publisher needs an offline transfer path. `/pishare continue --from file` reads a snapshot from a local file. This path needs no network and no service.

A local path can name any file on the machine. A draft, a key file, or a system file must stay out of reach. The adapter can also corrupt the source file if it opens the file for write.

The snapshot contract already fixes the snapshot locator form in rule 4e. A `file` locator is a bare file name under a source root. Rule 3f derives the session identity from the source root name and the file name.

## Decision

The `/share continue` command accepts a path for the `file` kind. A relative path resolves against the configured source root `PI_SHARE_FILE_ROOT`. An absolute path must resolve inside that root. The command passes the bare file name to the `file` source adapter.

The adapter reads one regular file under the source root. It resolves a symbolic link before the read and rejects a target outside the root. It opens the file for read only.

## Consequences

- The publisher configures one directory and can then name a file in it or in a subdirectory of it.
- A path can hold a space. The command reads the locator as the remainder of the argument, so the three-token count in `share-lifecycle.md` rule 37a does not apply to this kind.
- The snapshot locator keeps a credential, a home directory, and an absolute path out of the transfer document. The locator is safe in an error message and in a snapshot.
- A path outside the source root is a usage error. A symbolic link that leaves the root is an adapter error.
- Two files with the same name under one root share a session id, because rule 3f uses the file name only. The spec states this limit in `share-lifecycle.md`.
- A large file fails whole at the 21 MiB cap. The adapter returns no partial snapshot.
- A missing file, an invalid JSON body, and an unknown version each produce one error and no session.
- The source root gains no file. An import leaves the source file byte-identical.
- Rejected: a snapshot locator that holds a directory. It puts a local path in a transfer document.
- Rejected: a file write or a file lock on the source. A snapshot is a copy.
- Rejected: an unconfined path. It would read any file on the machine.
