# 0011 — Jira adapters delegate authentication to a local credential broker

- **Status:** Accepted
- **Date:** 2026-12-01

## Context

Atlassian authentication differs across Cloud and Data Center. It uses API tokens, OAuth 2.0 three-legged flow, and SSO. A publisher often has an Atlassian MCP server or the `acli` CLI with a stored login already.

A second login inside pishare copies the secret and the rotation work. Pi gives `ctx.executeTool()` only to tool handlers, not to command handlers. A slash command therefore cannot call an MCP tool directly.

## Decision

A Jira adapter gets data through a local CLI broker that holds its own Atlassian credential and never gives the credential to the adapter. The snapshot contract stays credential-agnostic.

## Consequences

- The adapter receives the source content or the write result, never the credential.
- Direct REST remains available for the service and a generic HTTPS source or destination.
- Rotation happens in the broker. A rotated token needs no pishare change and no restart.
- A Jira adapter needs the broker installed and signed in. A missing or signed-out broker is an adapter error.
- Command flows use a CLI broker, because a command handler cannot call an MCP tool.
- A Pi tool broker needs a separate decision, because rule 29 in `what/snapshot-contract.md` defines a process channel.
- MCP retrieval or push needs a tool-based flow and a separate decision.
- The adapter maps broker output to snapshot `v1`. A broker output change is an adapter change.
- Broker output is untrusted. The adapter validates it before it becomes a snapshot.
- Rejected: OAuth or API-token login inside pishare. It duplicates the secret and the rotation work.
- Rejected: a required Atlassian MCP server for commands. The extension API does not permit it.
- Rejected: reuse of the share upload key or owner key for Jira. It crosses origins.
