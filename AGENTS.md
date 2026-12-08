# Project

Pi share history — a Pi extension plus a self-hosted Node service that publishes Pi session history to a public read-only browser viewer.

## Specs

All specifications live in `.ai/spec/`. Start with `.ai/spec/README.md` for the project overview, reading order, and structure guide. Behavior contracts are in `.ai/spec/what/`. Codebase maps are in `.ai/spec/how/`.

Write and review spec text in ASD-STE100 style. See the "Spec Language" section in `.ai/spec/README.md`.

Spec changes follow the Spec Workflow in `.ai/spec/README.md`.

## Review and merge

Two gates. Do not skip one. One pull request carries both the approved spec and its implementation.

### Spec commit

1. An agent writes the spec commit.
2. An independent reviewer agent reviews the spec commit. The reviewer did not write the commit and holds no authoring context. Record the review round in a pull request comment.
3. The author fixes the P0 and P1 findings. Repeat steps 2 and 3 until a review round reports no P0 and no P1 findings. A pass by the author is not a review round.
4. Stop. A human reviews the spec and applies the `spec-approved` label. An agent MUST NOT apply `spec-approved` and MUST NOT add `ready-to-merge`, enable auto-merge, or merge the pull request while it holds spec text only. Exception: a pull request that only flips `[PLANNED]` markers to `[DONE]` for code that is already merged and tested needs no `spec-approved`. It MUST link the merged implementation pull request, and an agent may add `ready-to-merge` and merge it after a review round reports no P0 and no P1 findings.

### Implementation commit

1. Build against the approved spec. Add the implementation as a second commit on the same pull request branch. Do not create a separate implementation branch or pull request.
2. Do not amend, rebase, or force-push the approved spec commit. The human approval applies to that commit.
3. An independent reviewer agent reviews the implementation commit. Apply the same loop as the spec commit, with the implementation P0 and P1 definitions in `.ai/spec/README.md`.
4. An agent adds the `ready-to-merge` label and enables auto-merge (squash). Auto-merge merges the pull request.

## Development

- Node 22.18+ (`node:sqlite`, TypeScript type stripping). The service needs no dependencies.
- Install test dependencies: `npm ci --legacy-peer-deps --ignore-scripts`
- Run tests: `npm test` (all tests use `node:test`, jsdom, and real HTTP on ephemeral ports)
- Run the service locally: `UPLOAD_KEY=<24+ chars> PUBLIC_URL=http://localhost:9080 npm start`
- Run the extension against it: `PI_SHARE_URL=http://localhost:9080 PI_SHARE_KEY=<key> pi --extension ./extension/index.ts`
- Refresh committed browser libraries after version bumps: `npm run vendor:web`, then commit `web/vendor/` and the lockfile.
- Do not add a bundler, framework, CDN dependency, or Markdown rendering in the service.
