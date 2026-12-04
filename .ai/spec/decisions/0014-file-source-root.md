# 0014 — A file source reads one file under a configured source root

- **Status:** Accepted
- **Date:** 2026-12-04

## Context

A publisher needs an offline transfer path. `/pishare continue --from file` reads a snapshot from a local file. This path needs no network and no service.

A local path can name any file on the machine. A draft, a key file, or a system file must stay out of reach. The adapter can also corrupt the source file if it opens the file for write.

The snapshot contract already fixes the locator form in rule 4e. A file locator is a bare file name under a source root. Rule 3f derives the session identity from the source root name and the file name.

## Decision

The `file` source adapter reads one regular file under the configured source root `PI_SHARE_FILE_ROOT`. It resolves a symbolic link before the read. It rejects a link target outside the source root. It opens the file for read only.

## Consequences

- The publisher configures one directory. A file source needs no other setup.
- A bare file name keeps a credential, a home directory, and an absolute path out of the locator. The locator is safe in an error message and in a snapshot.
- A publisher who keeps snapshots in several directories sets `PI_SHARE_FILE_ROOT` to one of them, or copies the file into the root.
- A symbolic link that leaves the root is an error, not a read. A link inside the root is valid.
- A large file fails whole at the 21 MiB cap. The adapter returns no partial snapshot.
- A missing file, an invalid JSON body, and an unknown version each produce one error and no session.
- The source root gains no file. An import leaves the source file byte-identical.
- Rejected: an absolute path locator. It needs directory traversal rules, and it puts a local path in a snapshot locator.
- Rejected: a file write or a file lock on the source. A snapshot is a copy.
