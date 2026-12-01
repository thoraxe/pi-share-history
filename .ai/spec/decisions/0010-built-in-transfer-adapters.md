# 0010 — Transfer adapters are built-in extension modules

- **Status:** Accepted
- **Date:** 2026-12-01

## Context

The roadmap adds several snapshot sources and destinations: a share, a generic HTTPS URL, a Jira attachment, and a local file. Each adapter needs a locator syntax, a credential, and a failure mode.

A separate Pi package for each adapter gives independent release and install. It also adds package metadata, version skew against the extension, and an install step for each publisher. Remote adapter loading would let a server supply executable code to a publisher.

## Decision

Ship every adapter as a module inside the extension package, under `extension/adapters/`, and select it by an explicit adapter kind. Move data between adapters only through snapshot `v1`.

## Consequences

- One install gives a publisher every adapter. No package name, version, or registry entry exists for an adapter.
- An adapter change ships with an extension release. A publisher cannot upgrade one adapter alone.
- The extension never runs adapter code from a network origin. The trust boundary stays at the extension package.
- An adapter kind is explicit. A Jira URL is never read as a share URL.
- Source and destination credentials stay separate. An adapter uses a credential only at the origin that owns it.
- A new adapter needs a new kind, a source or destination role, and a test against snapshot `v1`. The new kind is not a snapshot version change. It needs no service change.
- Rejected: one Pi package per adapter. It adds install and version work for every publisher.
- Rejected: remote adapter loading. It gives a server control of publisher code.
- Rejected: one adapter that guesses the kind from the URL. It misreads a Jira URL as a share URL.
