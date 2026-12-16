import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { TIMEOUT_MS, writeSnapshot } from '../extension/adapters/jira-destination.mjs';
import { AdapterError } from '../extension/adapters/jira-source.mjs';
// Rule 46: the fake broker replaces a live Jira instance. The tests start it
// through `process.execPath` with `NODE_OPTIONS=--import`, so one shell-free
// spawn works on every platform (rule 29f). The locator is the one argument
// and the snapshot arrives on standard input (rule 29g).
const FIXTURE = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'jira-broker.mjs')).href;
// A decoy credential the broker owns. The adapter must never receive it
// (rules 29b and 46a).
const TOKEN = 'fake-broker-token-secret';
const LOCATOR = 'PROJ-1/sess-1.snapshot.v1.json';

// The snapshot the adapter writes. The source fields are the adapter's to set
// (rule 19t), so a test compares the broker input against the snapshot with
// the source replaced.
function snapshotFor(records = [{ id: 'r1', kind: 'user', timestamp: 1764756000000, text: 'hello' }], overrides = {}) {
  return {
    version: 1,
    session: { id: 'sess-1', title: 'project — 2026-12-03T10:00:00.000Z' },
    source: { kind: 'jira', locator: LOCATOR, retrievedAt: '2026-12-03T10:00:00.000Z' },
    created: '2026-12-03T09:00:00.000Z',
    updated: '2026-12-03T09:30:00.000Z',
    records,
    limits: { maxRecords: 10000, maxRecordBytes: 131072, maxBytes: 20971520 },
    ...overrides,
  };
}

const ENV = ['NODE_OPTIONS', 'PI_SHARE_FAKE_BROKER_FLOW', 'PI_SHARE_FAKE_BROKER_MODE', 'PI_SHARE_FAKE_BROKER_ERROR', 'PI_SHARE_FAKE_BROKER_LOG', 'PI_SHARE_FAKE_BROKER_STORE', 'PI_SHARE_FAKE_BROKER_TOKEN'];

// Configures the fake broker in write mode through the environment and
// restores every entry after the test. `readLog` returns the argument of each
// broker start, so a test can assert the one argument and that a rejected
// snapshot starts no broker at all.
function withBroker(t, { mode = 'ok', error, store } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-jira-write-'));
  const log = join(dir, 'broker.log');
  const storePath = join(dir, 'store.json');
  if (store !== undefined) writeFileSync(storePath, JSON.stringify(store));
  const previous = new Map(ENV.map(name => [name, process.env[name]]));
  process.env.NODE_OPTIONS = `--import ${FIXTURE}`;
  process.env.PI_SHARE_FAKE_BROKER_MODE = mode;
  process.env.PI_SHARE_FAKE_BROKER_FLOW = 'write';
  process.env.PI_SHARE_FAKE_BROKER_LOG = log;
  process.env.PI_SHARE_FAKE_BROKER_STORE = storePath;
  process.env.PI_SHARE_FAKE_BROKER_TOKEN = TOKEN;
  if (error !== undefined) process.env.PI_SHARE_FAKE_BROKER_ERROR = error;
  t.after(() => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    readLog: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : []),
    readStore: () => (existsSync(storePath) ? JSON.parse(readFileSync(storePath, 'utf8')) : {}),
  };
}

const write = (locator, snapshot, options = {}) => writeSnapshot(locator, snapshot, { broker: process.execPath, ...options });

test('the jira destination writes one snapshot through one broker call (19j, 19l, 19m, 19t, 29f, 29g, 46a)', async (t) => {
  const broker = withBroker(t);
  const snapshot = snapshotFor();
  const result = await write(LOCATOR, snapshot);
  // Rule 19: the result holds the locator and the boolean `ok`.
  assert.deepEqual(result, { locator: LOCATOR, ok: true });
  // Rules 29f and 46a: one broker call, the locator as the one argument, and
  // the snapshot on standard input. No credential travels with either.
  assert.deepEqual(broker.readLog(), [[LOCATOR]]);
  assert.equal(JSON.stringify(broker.readLog()).includes(TOKEN), false);
  const ticket = broker.readStore()['PROJ-1'];
  assert.ok(Array.isArray(ticket) && ticket.length === 1);
  assert.equal(ticket[0].attachmentName, 'sess-1.snapshot.v1.json');
  // Rule 19t with rule 19a: the broker input is the snapshot with the source
  // replaced, and no other field changed.
  assert.deepEqual(ticket[0].content, { ...snapshot, source: { kind: 'jira', locator: LOCATOR, retrievedAt: snapshot.source.retrievedAt } });
  assert.equal(JSON.stringify(ticket[0].content).includes(TOKEN), false);
  // Rule 19m: the broker uploads the snapshot whole, not split.
  assert.equal(ticket[0].content.records.length, 1);
});

test('a repeated write replaces the same-name attachment and keeps the others (19n, 46b)', async (t) => {
  const other = { attachmentName: 'other.snapshot.v1.json', content: { version: 1 } };
  const stale = { attachmentName: 'sess-1.snapshot.v1.json', content: { version: 1 } };
  const broker = withBroker(t, { store: { PROJ: [], 'PROJ-1': [other, stale] } });
  await write(LOCATOR, snapshotFor([{ id: 'r2', kind: 'user', timestamp: 2, text: 'again' }]));
  const ticket = broker.readStore()['PROJ-1'];
  // Rule 19n: after a successful write the ticket holds exactly one attachment
  // with that name, and the other attachments stay.
  assert.equal(ticket.filter(att => att.attachmentName === 'sess-1.snapshot.v1.json').length, 1);
  assert.equal(ticket.length, 2);
  assert.ok(ticket.some(att => att.attachmentName === 'other.snapshot.v1.json' && att.content.version === other.content.version));
  assert.equal(ticket.find(att => att.attachmentName === 'sess-1.snapshot.v1.json').content.records[0].id, 'r2');
});

test('a broker failure becomes an adapter error that names the kind and the locator (19o, 19p, 19q, 26, 46c)', async (t) => {
  for (const error of ['the ticket PROJ-9 is missing', 'the broker has no permission to attach files', 'the upload failed', 'the site rejects the snapshot size']) {
    const broker = withBroker(t, { mode: 'fail', error });
    const failure = await write(LOCATOR, snapshotFor()).then(() => null, error => error);
    assert.ok(failure instanceof AdapterError, error);
    assert.match(failure.message, new RegExp(`^jira: ${LOCATOR}: the broker reported: ${error}$`));
    // Rules 26 and 29b: the error holds no credential, and a failed write
    // changes no ticket.
    assert.equal(failure.message.includes(TOKEN), false);
    assert.deepEqual(broker.readStore(), {});
  }
});

test('the jira destination rejects malformed broker output, a non-zero exit, and a zero exit with no result (19q, 29g, 46g)', async (t) => {
  withBroker(t, { mode: 'not-json' });
  await assert.rejects(write(LOCATOR, snapshotFor()), /jira: PROJ-1\/sess-1\.snapshot\.v1\.json: the broker result is not JSON/);
  withBroker(t, { mode: 'array' });
  await assert.rejects(write(LOCATOR, snapshotFor()), /jira: PROJ-1\/sess-1\.snapshot\.v1\.json: the broker result is not a JSON object/);
  withBroker(t, { mode: 'wrong-type' });
  await assert.rejects(write(LOCATOR, snapshotFor()), /field "issueKey" is a number/);
  withBroker(t, { mode: 'missing-field' });
  await assert.rejects(write(LOCATOR, snapshotFor()), /field "attachmentName" is missing/);
  // Rule 19p: a failure result must hold `error`.
  withBroker(t, { mode: 'fail-no-error' });
  await assert.rejects(write(LOCATOR, snapshotFor()), /the broker result field "error" is missing; it must be a string/);
  withBroker(t, { mode: 'nonzero' });
  await assert.rejects(write(LOCATOR, snapshotFor()), /jira: PROJ-1\/sess-1\.snapshot\.v1\.json: the broker exited with status 3/);
  // Rule 29g: a zero exit status without a result is an adapter error.
  withBroker(t, { mode: 'no-result' });
  await assert.rejects(write(LOCATOR, snapshotFor()), /jira: PROJ-1\/sess-1\.snapshot\.v1\.json: the broker returned no result/);
});

test('the jira destination rejects a result that names another issue or attachment (19r)', async (t) => {
  withBroker(t, { mode: 'wrong-issue' });
  await assert.rejects(write(LOCATOR, snapshotFor()), /broker issue key "OTHER-9" differs from the locator issue key/);
  withBroker(t, { mode: 'wrong-attachment' });
  await assert.rejects(write(LOCATOR, snapshotFor()), /broker attachment name "other\.json" differs from the locator attachment name/);
});

test('the jira destination stops a broker that does not exit and reports a timeout (29f, 29h, 46g)', async (t) => {
  assert.equal(TIMEOUT_MS, 60000);
  withBroker(t, { mode: 'hang' });
  // The test passes a short seam so the 60 s production value stays fixed.
  await assert.rejects(write(LOCATOR, snapshotFor(), { timeoutMs: 200 }), /jira: PROJ-1\/sess-1\.snapshot\.v1\.json: the broker did not exit within 200 ms/);
});

test('the jira destination starts a broker script through process.execPath (29i, 31d)', async (t) => {
  // The broker path ends in `.js` and in `.mjs`, so rule 29i applies. The
  // copies drop the shebang line: a broker that the adapter spawned directly
  // could not run, so a completed write proves that the adapter used
  // `process.execPath`. The `NODE_OPTIONS` preload stays unset, unlike the
  // binary-path tests above.
  const dir = mkdtempSync(join(tmpdir(), 'pi-jira-write-script-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // A `.js` copy needs a package.json that marks the directory as ESM.
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
  const source = readFileSync(fileURLToPath(FIXTURE), 'utf8').split('\n').slice(1).join('\n');
  const scripts = ['.js', '.mjs'].map(extension => {
    const path = join(dir, `broker${extension}`);
    writeFileSync(path, source);
    return path;
  });
  const storePath = join(dir, 'store.json');
  // The binary-path tests above register `t.after` hooks per `withBroker`
  // call, and those hooks run in registration order. A test that calls
  // `withBroker` more than once can so leave a stale entry that points at a
  // removed directory. Clear every fake-broker entry, so the script runs with
  // only the entries it needs.
  const previous = Object.fromEntries(['NODE_OPTIONS', ...Object.keys(process.env).filter(name => name.startsWith('PI_SHARE_FAKE_BROKER'))].map(name => [name, process.env[name]]));
  for (const name of Object.keys(previous)) delete process.env[name];
  process.env.PI_SHARE_FAKE_BROKER_MODE = 'ok';
  process.env.PI_SHARE_FAKE_BROKER_FLOW = 'write';
  process.env.PI_SHARE_FAKE_BROKER_STORE = storePath;
  t.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  });
  for (const broker of scripts) {
    const result = await write(LOCATOR, snapshotFor(), { broker });
    assert.deepEqual(result, { locator: LOCATOR, ok: true }, broker);
    // The script broker stored the snapshot from standard input (rule 29g).
    const ticket = JSON.parse(readFileSync(storePath, 'utf8'))['PROJ-1'];
    assert.equal(ticket.filter(att => att.attachmentName === 'sess-1.snapshot.v1.json').length, 1, broker);
  }
});

test('the jira destination validates the snapshot before it starts the broker (19s, 25, 6, 6b, 8, 45h, 46k)', async (t) => {
  const cases = [
    ['an unknown snapshot version', snapshotFor(undefined, { version: 9 }), /version is 9; this reader supports version 1/],
    ['a record count over the limit', snapshotFor(Array.from({ length: 10001 }, (_, index) => ({ id: `r${index}`, kind: 'user', timestamp: index, text: 'x' }))), /holds 10001 records; this reader accepts 10000/],
    ['duplicate record ids', snapshotFor([
      { id: 'r1', kind: 'user', timestamp: 1, text: 'a' },
      { id: 'r1', kind: 'user', timestamp: 2, text: 'b' },
    ]), /records\[1\] repeats the record id "r1"/],
    ['a record field outside the allowlist', snapshotFor([{ id: 'r1', kind: 'user', timestamp: 1, text: 'x', signature: 'sig' }]), /field "signature"/],
    ['record bodies over the 20 MiB budget', snapshotFor(Array.from({ length: 900 }, (_, index) => ({ id: `r${index}`, kind: 'user', timestamp: index, text: 'a'.repeat(24000) }))), /the record bodies are \d+ bytes; the limit is 20971520/],
    ['a snapshot over the 21 MiB total', snapshotFor(undefined, { padding: 'a'.repeat(21 * 1024 * 1024) }), /the snapshot is \d+ bytes; the limit is 22020096/],
    ['a missing top-level field', snapshotFor(undefined, { updated: undefined }), /updated is missing/],
  ];
  for (const [name, snapshot, pattern] of cases) {
    const broker = withBroker(t);
    await assert.rejects(write(LOCATOR, snapshot), error => {
      assert.match(error.message, pattern, name);
      return true;
    }, name);
    // Rules 19s and 45h: the broker never started and no attachment was written.
    assert.deepEqual(broker.readLog(), [], name);
    assert.deepEqual(broker.readStore(), {}, name);
  }
});

test('the jira destination rejects an attachment name that differs from the rule 10 file name (19k, 10)', async (t) => {
  const broker = withBroker(t);
  await assert.rejects(write('PROJ-1/other.snapshot.v1.json', snapshotFor()), /jira: PROJ-1\/other\.snapshot\.v1\.json: the attachment name must equal "sess-1\.snapshot\.v1\.json"/);
  assert.deepEqual(broker.readLog(), []);
  assert.deepEqual(broker.readStore(), {});
});

test('the jira destination rejects a locator that fails the rule 4h form (19k, 4h)', async () => {
  for (const locator of ['', 'PROJ-1', 'proj-1/x.snapshot.v1.json', 'PROJ', 'PROJ-1/.', 'PROJ-1/..', 'PROJ-1/a/b', 'PROJ-1/a\\b']) {
    const error = await write(locator, snapshotFor()).then(() => null, error => error);
    assert.ok(error instanceof AdapterError, locator);
    assert.match(error.message, /issue key|bare file name|"<issue key>\/<attachment name>"/, locator);
  }
});

test('a missing broker path is an adapter error that starts no write (29e)', async () => {
  await assert.rejects(write(LOCATOR, snapshotFor(), { broker: join(tmpdir(), `pi-missing-broker-${Math.random()}`) }), /jira: PROJ-1\/sess-1\.snapshot\.v1\.json: the broker cannot start/);
  await assert.rejects(write(LOCATOR, snapshotFor(), { broker: '' }), /jira: PROJ-1\/sess-1\.snapshot\.v1\.json: the broker path is missing from configuration/);
});
