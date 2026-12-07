# 0014 — A file source reads one file under a configured source root

- **Status:** Accepted
- **Date:** 2026-12-04

## Context

A publisher needs an offline transfer path. `/pishare continue --from file` reads a snapshot from a local file. This path needs no network and no service.

A local path can name any file on the machine. A draft, a key file, or a system file must stay out of reach. The adapter can also corrupt the source file if it opens the file for write.

The snapshot contract already fixes the snapshot locator form in rule 4e. A `file` locator is a bare file name under a source root. Rule 3f derives the session identity from the source root name and the file name.

## Decision

The `/share continue` command accepts a path for the `file` kind. A relative path resolves against the configured source root `PI_SHARE_FILE_ROOT`. An absolute path must resolve inside that root. The resolved path must name a file directly in the root. The command passes the bare file name to the `file` source adapter.

The adapter reads one regular file under the source root. It resolves a symbolic link before the read and rejects a target outside the root. It opens the file for read only. It validates the snapshot in the file and does not change it. It accepts any known `source.kind` and keeps the source fields from the file.

The command decides which kinds it imports, so the adapter does not reject a known kind. An unknown kind stays an adapter error in `snapshot-contract.md` rule 4d.

## Consequences

- The publisher configures one directory and can then name a file in it.
- A path can hold a space. The command reads the locator as the remainder of the argument, so the three-token count in `share-lifecycle.md` rule 37a does not apply to this kind.
- The snapshot locator keeps a credential, a home directory, and an absolute path out of the transfer document. The locator is safe in an error message and in a snapshot.
- A path outside the source root is a usage error. A symbolic link that leaves the root is an adapter error.
- A subdirectory path is a usage error. The snapshot locator is a bare file name, so a subdirectory would discard a path part and could read another file.
- A large file fails whole at the 21 MiB cap. The adapter returns no partial snapshot.
- A missing file, an unreadable file, an invalid JSON body, and an unknown version each produce one error and no session.
- The adapter reads the source fields from the file. It does not rewrite `source.kind`, `source.locator`, or `source.retrievedAt`. An unknown kind is an unsupported-adapter error.
- A snapshot that a publisher saved from another source keeps its true origin. A file with `source.kind: https` imports with the original URL in the import marker.
- The command rejects a file that names `source.kind: share`. A saved share snapshot needs the canonical share URL, and rule `30b` builds it from `PI_SHARE_URL`. This kind needs no service.
- The source root gains no file. An import leaves the source file byte-identical.
- Rejected: a snapshot locator that holds a directory. It puts a local path in a transfer document.
- Rejected: a subdirectory locator that keeps only the file name. It can read a different file than the publisher names.
- Rejected: an adapter that rewrites the source fields of the file. The file holds a finished snapshot.
- Rejected: a kind check that requires `source.kind: file`. Nothing in `v1` produces such a snapshot, so offline transfer of a saved snapshot would fail.
- Rejected: a saved share snapshot through this kind. The import marker and `customType` need the canonical share URL, so the `share` kind keeps its own read path.
- Rejected: a file write or a file lock on the source. A snapshot is a copy.
- Rejected: an unconfined path. It would read any file on the machine.
