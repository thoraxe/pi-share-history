---
name: spec-implement
description: Implement an approved pi-share-history spec. Use when building code against a spec PR with the `spec-approved` label, changing server/, extension/, web/, or tests, or converting PLANNED markers to DONE.
---

# Spec implementation

Build against the approved spec. The spec is the contract. Do not merge behavior that the spec does not describe.

## Preconditions

Stop and report when either condition is false:

1. The spec PR is open.
2. A human applied the `spec-approved` label to the spec PR.

An agent MUST NOT apply `spec-approved`. That label is the human approval gate. Do not start implementation before it exists. Exception: a pull request that only flips `[PLANNED]` markers to `[DONE]` for already-merged, already-tested code is not an implementation target; see the exception near the end of this skill.

Check with:

```bash
gh pr view <spec-pr> --repo thoraxe/pi-share-history --json state,labels
```

## Read first

1. The `what/` file with the new rules. Note each rule number and marker.
2. The matching `how/` file. It maps the current code.
3. `AGENTS.md`, `.ai/spec/README.md`, and `.ai/spec/constraints.md`. The P0 and P1 definitions for an implementation commit are in `.ai/spec/README.md`.
4. The tests for the changed behavior, under `test/`.

## Plan

1. Check out the spec PR branch, for example `spec/<slug>`. Add the implementation to that branch. Do not create an `impl/<slug>` branch.
2. Map each new rule to a code change and a test. Write the mapping down before you edit.
3. If a rule is impossible or wrong, stop. Change the spec first in a separate PR. Do not code around the spec.

## Implement

1. Keep the stack. Do not add a bundler, framework, or CDN dependency. Do not add Markdown rendering in the service.
2. Keep Node 22.18+ support. Use `node:test`, jsdom, and real HTTP on ephemeral ports for tests.
3. Keep the viewer read-only. Keep transcripts public by default. Do not add browser credentials.
4. Serve browser assets from the service origin only.
5. Write or update a test for each new rule. Update an existing test when the rule changes that behavior. Do not delete coverage.
6. Run `npm test` before you commit.
7. If a vendored browser library changes, run `npm run vendor:web`. Commit `web/vendor/` and the lockfile.
8. Change each shipped marker from `[PLANNED: #N]` to `[DONE: #N]` in the same PR.
9. Update the `how/` file when the code map changes. Keep `what/` unchanged unless the spec is wrong.

## Verify

Check each changed rule against its test:

- The test fails without the change.
- The test passes with the change.
- The test checks the observable behavior, not an implementation detail.

Run the full suite. Report the count of pass and fail.

## Commit and update the PR

1. Stage the code, test, spec marker, and `how/` changes. Do not stage unrelated files.
2. Commit with a message that names the behavior, for example `Group tool activity per turn (#3)`. Keep the approved spec commit and add this implementation as the next commit.
3. Push the same branch to the `fork` remote. This updates the spec PR. Do not open a separate implementation PR.
4. Update the PR body or add a comment. Do not link a separate spec PR, because this PR holds the spec change. Use these sections: Summary, Rules implemented, Tests, Manual checks.
5. List each rule number next to its code change and its test.
6. Report the manual checks that need a browser. Unit tests cover rendering logic only.
7. Run the implementation review round yourself. Do not ask the operator for permission; it is part of this workflow. Dispatch an independent reviewer agent that did not write the commits, with its model thinking level set to medium. Give it the PR, the implementation commit, the P0 and P1 definitions from `.ai/spec/README.md`, and the guardrails. If no subagent tool is available, ask the operator to run the reviewer in a separate session; do not self-review. It must not modify files, push, or label. Record each round in a PR comment. Fix the P0 and P1 findings and repeat the review until a round reports no P0 and no P1 findings. A pass by the author is not a review round. The final comment names each finding from every round with its outcome and MUST end with the line "No P0 or P1 findings".
8. Add the `ready-to-merge` label and enable auto-merge (squash) only after a review round reports no P0 and no P1 findings. The definitions are in `.ai/spec/README.md`. A PR that holds spec text only MUST NOT get `ready-to-merge`. Exception: a pull request that only flips `[PLANNED]` markers to `[DONE]` for code that is already merged and tested needs no `spec-approved`. It MUST link the merged implementation pull request, and an agent may add `ready-to-merge` and merge it after a review round reports no P0 and no P1 findings.

## Guardrails

- Use one spec change per PR.
- Do not create a separate implementation branch or PR. The implementation is a second commit on the spec PR.
- Do not amend, rebase, or force-push the approved spec commit. The human approval applies to that commit.
- Do not mix an unrelated fix into the PR.
- Do not edit `what/` rules to match the code. Edit the code to match the rules.
- Do not add a secret to the repo or a transcript.
- Do not weaken CSP, same-origin, or read-only behavior.
