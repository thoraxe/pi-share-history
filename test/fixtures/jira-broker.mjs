#!/usr/bin/env node
// A fake Jira credential broker for tests (rules 18u, 18v, 19m to 19p, and 44
// to 46k of `.ai/spec/what/snapshot-contract.md` and
// `.ai/spec/what/share-lifecycle.md`). The real broker is external software
// that holds its own credential. This fake emulates the broker result shapes,
// so the tests never reach a live Jira instance.
//
// The tests start it through `process.execPath` with `NODE_OPTIONS=--import`
// pointing at this file, so one shell-free spawn works on every platform
// (rule 29f). The locator arrives as the last command-line argument, both in
// that form and in a direct `node jira-broker.mjs <locator>` run.
//
// Behavior comes from the environment:
// - PI_SHARE_FAKE_BROKER_FLOW: `read` (default) or `write`. The write flow
//   takes the snapshot as JSON on standard input (rule 29g) and records it in
//   the ticket store, emulating the delete-before-upload replace of rule 19n.
// - PI_SHARE_FAKE_BROKER_MODE: `ok` (default), `fail`, `fail-no-error`,
//   `not-json`, `array`, `wrong-type`, `missing-field`, `wrong-issue`,
//   `wrong-attachment`, `bad-attachment`, `nonzero`, `no-result`, `huge`, or
//   `hang`.
// - PI_SHARE_FAKE_BROKER_CONTENT: path of a JSON file with the content body.
// - PI_SHARE_FAKE_BROKER_STORE: path of a JSON file that holds the tickets and
//   their attachments. A write updates it; a read resolves the attachment from
//   it instead of the content file, so a push and a later import share one
//   fake ticket.
// - PI_SHARE_FAKE_BROKER_CANDIDATE: the candidate the broker resolves when the
//   locator names no attachment.
// - PI_SHARE_FAKE_BROKER_ERROR: the failure text of the `fail` mode.
// - PI_SHARE_FAKE_BROKER_LOG: a file that records each start and its argument.
// - PI_SHARE_FAKE_BROKER_STDIN_LOG: a file that records what a read received on
//   standard input (rule 29j).
// - PI_SHARE_FAKE_BROKER_TOKEN: a decoy credential the broker never prints.

import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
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
const flow = process.env.PI_SHARE_FAKE_BROKER_FLOW ?? 'read';
const storePath = process.env.PI_SHARE_FAKE_BROKER_STORE;

const slash = locator.indexOf('/');
const issueKey = slash === -1 ? locator : locator.slice(0, slash);
const requestedName = slash === -1 ? undefined : locator.slice(slash + 1);
const candidate = process.env.PI_SHARE_FAKE_BROKER_CANDIDATE ?? `${issueKey}.snapshot.v1.json`;
const name = requestedName ?? candidate;
const now = new Date().toISOString();

const send = value => { process.stdout.write(JSON.stringify(value)); };
const fail = error => { send({ ok: false, error }); process.exit(0); };
const readStore = () => (storePath && existsSync(storePath)) ? JSON.parse(readFileSync(storePath, 'utf8')) : {};

// Every start is recorded, so a test can assert the one argument (rules 29f
// and 46a) and that a rejected locator starts no broker (rules 44b and 46d).
if (process.env.PI_SHARE_FAKE_BROKER_LOG) {
  appendFileSync(process.env.PI_SHARE_FAKE_BROKER_LOG, `${JSON.stringify([locator])}\n`);
}

// Rule 29j: a source read gives the broker an empty standard input. The test
// records what the broker received on standard input, so it can assert that
// the input is empty. This runs only for a read, so it cannot consume the
// snapshot of a write. The adapter closes the pipe, so this read cannot hang.
if (flow !== 'write' && process.env.PI_SHARE_FAKE_BROKER_STDIN_LOG) {
  appendFileSync(process.env.PI_SHARE_FAKE_BROKER_STDIN_LOG, readFileSync(0, 'utf8'));
}

// Rules 29g and 19l: the write flow receives the snapshot as JSON on standard
// input and the locator as the one argument.
if (flow === 'write') {
  const input = readFileSync(0, 'utf8');
  switch (mode) {
    // Rules 19m and 19n: upload the snapshot as one attachment, after the
    // broker deletes an existing attachment with the same name. Other
    // attachments stay unchanged.
    case 'ok': {
      const store = readStore();
      const ticket = (store[issueKey] ?? []).filter(att => att.attachmentName !== name);
      ticket.push({ attachmentName: name, content: JSON.parse(input) });
      store[issueKey] = ticket;
      if (storePath) writeFileSync(storePath, JSON.stringify(store));
      // Rule 19p: the success shape.
      send({ ok: true, issueKey, attachmentName: name });
      process.exit(0);
    }
    // Rule 19o: a missing ticket, a permission failure, an upload failure, or
    // a snapshot size that the site rejects.
    case 'fail':
      fail(process.env.PI_SHARE_FAKE_BROKER_ERROR ?? 'the broker failed');
    // Rule 19p: a failure result must hold `error`.
    case 'fail-no-error':
      send({ ok: false });
      process.exit(0);
    // Rules 19p and 19q: malformed result shapes.
    case 'not-json':
      process.stdout.write('this is not json');
      process.exit(0);
    case 'array':
      process.stdout.write('[]');
      process.exit(0);
    case 'wrong-type':
      send({ ok: true, issueKey: 123, attachmentName: name });
      process.exit(0);
    case 'missing-field':
      send({ ok: true, issueKey });
      process.exit(0);
    // Rule 19r: a result that names another issue or attachment.
    case 'wrong-issue':
      send({ ok: true, issueKey: 'OTHER-9', attachmentName: name });
      process.exit(0);
    case 'wrong-attachment':
      send({ ok: true, issueKey, attachmentName: 'other.json' });
      process.exit(0);
    // Rule 29g: a zero exit status without a result.
    case 'no-result':
      process.exit(0);
    // Rule 19q: a zero-exit status does not rescue a non-zero one.
    case 'nonzero':
      send({ ok: true, issueKey, attachmentName: name });
      process.exit(3);
    // Rule 29f: a broker that does not exit. The wait blocks this write, so
    // the process stays alive until the adapter stops it.
    case 'hang':
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
      process.exit(0);
    default:
      process.stderr.write(`unknown fake broker mode: ${mode}\n`);
      process.exit(2);
  }
}

switch (mode) {
  // Rule 18v: the success shape. Rule 18u: without a fragment the broker
  // resolves the unique candidate attachment. A configured store resolves the
  // attachment from the fake ticket, so a later import reads what a push wrote.
  case 'ok': {
    let content;
    let resolvedName = name;
    if (storePath) {
      const store = readStore();
      const ticket = store[issueKey];
      if (!ticket) fail('the ticket is missing');
      if (requestedName) {
        const hit = ticket.find(att => att.attachmentName === requestedName);
        if (!hit) fail('the attachment is missing');
        content = hit.content;
      } else {
        const candidates = ticket.filter(att => att.attachmentName.endsWith('.snapshot.v1.json'));
        if (!candidates.length) fail('the ticket holds no candidate attachment');
        if (candidates.length > 1) fail(`the ticket holds ${candidates.length} candidate attachments`);
        content = candidates[0].content;
        resolvedName = candidates[0].attachmentName;
      }
    } else {
      content = JSON.parse(readFileSync(process.env.PI_SHARE_FAKE_BROKER_CONTENT, 'utf8'));
    }
    send({ ok: true, issueKey, attachmentName: resolvedName, retrievedAt: now, content });
    process.exit(0);
  }
  // Rule 18u: a missing ticket, a missing attachment, an authentication
  // failure, an ambiguous ticket, or a ticket with no candidate.
  case 'fail':
    fail(process.env.PI_SHARE_FAKE_BROKER_ERROR ?? 'the broker failed');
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
