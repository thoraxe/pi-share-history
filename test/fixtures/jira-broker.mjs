#!/usr/bin/env node
// A fake Jira credential broker for tests (rules 18u, 18v, and 44 of
// `.ai/spec/what/snapshot-contract.md` and `.ai/spec/what/share-lifecycle.md`).
// The real broker is external software that holds its own credential. This
// fake emulates the broker result shapes, so the tests never reach a live Jira
// instance.
//
// The tests start it through `process.execPath` with `NODE_OPTIONS=--import`
// pointing at this file, so one shell-free spawn works on every platform
// (rule 29f). The locator arrives as the last command-line argument, both in
// that form and in a direct `node jira-broker.mjs <locator>` run.
//
// Behavior comes from the environment:
// - PI_SHARE_FAKE_BROKER_MODE: `ok` (default), `fail`, `not-json`, `array`,
//   `wrong-type`, `missing-field`, `wrong-issue`, `wrong-attachment`,
//   `bad-attachment`, `nonzero`, `huge`, or `hang`.
// - PI_SHARE_FAKE_BROKER_CONTENT: path of a JSON file with the content body.
// - PI_SHARE_FAKE_BROKER_CANDIDATE: the candidate the broker resolves when the
//   locator names no attachment.
// - PI_SHARE_FAKE_BROKER_ERROR: the failure text of the `fail` mode.
// - PI_SHARE_FAKE_BROKER_LOG: a file that records each start and its argument.
// - PI_SHARE_FAKE_BROKER_TOKEN: a decoy credential the broker never prints.

import { appendFileSync, readFileSync } from 'node:fs';
import { isAbsolute, relative } from 'node:path';

// The tests start this script through `process.execPath` with `NODE_OPTIONS
// --import`, so node resolves the locator argument to an absolute main-entry
// path before this module runs. Undo that resolution to recover the locator.
// A valid locator holds exactly one `/` and no `\` (rule 4h), so restoring
// the separators is exact. A direct `node jira-broker.mjs <locator>` run keeps
// the raw argument and needs no change.
const rawArgument = process.argv.at(-1) ?? '';
const locator = (isAbsolute(rawArgument) ? relative(process.cwd(), rawArgument) : rawArgument).replaceAll('\\', '/');
const mode = process.env.PI_SHARE_FAKE_BROKER_MODE ?? 'ok';

// Every start is recorded, so a test can assert the one argument (rule 29f)
// and that a rejected locator starts no broker (rule 44b).
if (process.env.PI_SHARE_FAKE_BROKER_LOG) {
  appendFileSync(process.env.PI_SHARE_FAKE_BROKER_LOG, `${JSON.stringify([locator])}\n`);
}

const slash = locator.indexOf('/');
const issueKey = slash === -1 ? locator : locator.slice(0, slash);
const requestedName = slash === -1 ? undefined : locator.slice(slash + 1);
const candidate = process.env.PI_SHARE_FAKE_BROKER_CANDIDATE ?? `${issueKey}.snapshot.v1.json`;
const name = requestedName ?? candidate;
const now = new Date().toISOString();

const send = value => { process.stdout.write(JSON.stringify(value)); };

switch (mode) {
  // Rule 18v: the success shape. Rule 18u: without a fragment the broker
  // resolves the unique candidate attachment.
  case 'ok':
    send({
      ok: true, issueKey, attachmentName: name, retrievedAt: now,
      content: JSON.parse(readFileSync(process.env.PI_SHARE_FAKE_BROKER_CONTENT, 'utf8')),
    });
    process.exit(0);
  // Rule 18u: a missing ticket, a missing attachment, an authentication
  // failure, an ambiguous ticket, or a ticket with no candidate.
  case 'fail':
    send({ ok: false, error: process.env.PI_SHARE_FAKE_BROKER_ERROR ?? 'the broker failed' });
    process.exit(0);
  // Rule 18w: malformed output shapes.
  case 'not-json':
    process.stdout.write('this is not json');
    process.exit(0);
  case 'array':
    process.stdout.write('[]');
    process.exit(0);
  case 'wrong-type':
    send({ ok: true, issueKey: 123, attachmentName: name, retrievedAt: 456, content: 'no' });
    process.exit(0);
  case 'missing-field':
    send({ ok: true, issueKey });
    process.exit(0);
  // Rule 18x: a result that names another issue or attachment.
  case 'wrong-issue':
    send({ ok: true, issueKey: 'OTHER-9', attachmentName: name, retrievedAt: now, content: { version: 1 } });
    process.exit(0);
  case 'wrong-attachment':
    send({ ok: true, issueKey, attachmentName: 'other.json', retrievedAt: now, content: { version: 1 } });
    process.exit(0);
  case 'bad-attachment':
    send({ ok: true, issueKey, attachmentName: '../escape.snapshot.v1.json', retrievedAt: now, content: { version: 1 } });
    process.exit(0);
  // Rule 18w: a zero-exit status does not rescue a non-zero one.
  case 'nonzero':
    send({ ok: true, issueKey, attachmentName: name, retrievedAt: now, content: { version: 1 } });
    process.exit(3);
  // Rule 8: an oversized content body. More than the 21 MiB snapshot cap.
  case 'huge':
    process.stdout.write(`{"ok":true,"issueKey":"${issueKey}","attachmentName":"${name}","retrievedAt":"${now}","content":{"padding":"`);
    process.stdout.write(Buffer.alloc(22 * 1024 * 1024, 32));
    process.stdout.write('"}');
    process.exit(0);
  // Rule 29f: a broker that does not exit. The wait blocks this import, so the
  // process stays alive until the adapter stops it.
  case 'hang':
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    process.exit(0);
  default:
    process.stderr.write(`unknown fake broker mode: ${mode}\n`);
    process.exit(2);
}
