import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { AdapterError, TIMEOUT_MS, readSnapshot } from '../extension/adapters/jira-source.mjs';
import { MAX_SNAPSHOT_BYTES } from '../extension/snapshot.mjs';

// Rule 44: the fake broker replaces a live Jira instance. The tests start it
// through `process.execPath` with `NODE_OPTIONS=--import`, so one shell-free
// spawn works on every platform (rule 29f). The locator is the one argument.
const FIXTURE = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'jira-broker.mjs')).href;
const SITE = 'https://jira.example.test';
// A decoy credential the broker owns. The adapter must never receive it
// (rules 29b and 44d).
const TOKEN = 'fake-broker-token-secret';
const ISO_Z = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

// The attachment body the fake broker returns. The adapter rebuilds the
// session and source from the broker result, so these fields are ignored.
function contentFor(records = [{ id: 'r1', kind: 'user', timestamp: 1764756000000, text: 'hello' }], overrides = {}) {
  return {
    version: 1,
    session: { id: 'content-session', title: 'Content session' },
    source: { kind: 'jira', locator: 'ignored', retrievedAt: '2026-12-03T10:00:00.000Z' },
    created: '2026-12-03T09:00:00.000Z',
    updated: '2026-12-03T09:30:00.000Z',
    records,
    limits: { maxRecords: 10000, maxRecordBytes: 131072, maxBytes: 20971520 },
    ...overrides,
  };
}

const ENV = ['NODE_OPTIONS', 'PI_SHARE_FAKE_BROKER_MODE', 'PI_SHARE_FAKE_BROKER_CONTENT', 'PI_SHARE_FAKE_BROKER_CANDIDATE', 'PI_SHARE_FAKE_BROKER_ERROR', 'PI_SHARE_FAKE_BROKER_LOG', 'PI_SHARE_FAKE_BROKER_STDIN_LOG', 'PI_SHARE_FAKE_BROKER_TOKEN'];

// Writes the content body, configures the fake broker through the environment,
// and restores every entry after the test. `readLog` returns the argument of
// each broker start, so a test can assert the one argument and that no broker
// started at all.
function withBroker(t, { mode = 'ok', content, candidate, error } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-jira-broker-'));
  const contentPath = join(dir, 'content.json');
  writeFileSync(contentPath, JSON.stringify(content ?? contentFor()));
  const log = join(dir, 'broker.log');
  const stdinLog = join(dir, 'stdin.log');
  const previous = new Map(ENV.map(name => [name, process.env[name]]));
  process.env.NODE_OPTIONS = `--import ${FIXTURE}`;
  process.env.PI_SHARE_FAKE_BROKER_MODE = mode;
  process.env.PI_SHARE_FAKE_BROKER_CONTENT = contentPath;
  process.env.PI_SHARE_FAKE_BROKER_LOG = log;
  process.env.PI_SHARE_FAKE_BROKER_STDIN_LOG = stdinLog;
  process.env.PI_SHARE_FAKE_BROKER_TOKEN = TOKEN;
  if (candidate !== undefined) process.env.PI_SHARE_FAKE_BROKER_CANDIDATE = candidate;
  if (error !== undefined) process.env.PI_SHARE_FAKE_BROKER_ERROR = error;
  t.after(() => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    readLog: () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)),
    readStdin: () => (existsSync(stdinLog) ? readFileSync(stdinLog, 'utf8') : undefined),
  };
}

const read = (locator, options = {}) => readSnapshot(locator, { broker: process.execPath, siteOrigin: SITE, ...options });

test('the jira source reads one attachment through one broker call and builds the snapshot (18s, 18t, 18v, 18y, 18z, 5, 7a, 29f)', async (t) => {
  const broker = withBroker(t, { content: contentFor([
    { id: 'r1', kind: 'user', timestamp: 1764756000000, text: 'First prompt' },
    { id: 'r2', kind: 'assistant', timestamp: 1764756600000, text: 'First answer' },
  ]) });
  const snapshot = await read('PROJ-1/report.snapshot.v1.json');
  assert.equal(snapshot.version, 1);
  assert.deepEqual(snapshot.records.map(record => record.text), ['First prompt', 'First answer']);
  assert.equal(snapshot.source.kind, 'jira');
  assert.equal(snapshot.source.locator, 'PROJ-1/report.snapshot.v1.json');
  assert.match(snapshot.source.retrievedAt, ISO_Z);
  assert.equal(snapshot.created, new Date(1764756000000).toISOString());
  assert.equal(snapshot.updated, new Date(1764756600000).toISOString());
  assert.deepEqual(snapshot.limits, { maxRecords: 10000, maxRecordBytes: 131072, maxBytes: 20971520 });
  // Rules 3d, 3f, and 18z: the id is the digest of the source identity, not
  // the id the content holds.
  assert.equal(snapshot.session.id, createHash('sha256').update(`${SITE}\nPROJ-1\nreport.snapshot.v1.json`, 'utf8').digest('hex'));
  assert.notEqual(snapshot.session.id, 'content-session');
  assert.equal(snapshot.session.title, 'PROJ-1: report.snapshot.v1.json');
  // Rules 29f and 44d: one broker call, the locator as the one argument, and
  // no credential in the argument or the snapshot.
  assert.deepEqual(broker.readLog(), [['PROJ-1/report.snapshot.v1.json']]);
  assert.equal(JSON.stringify(broker.readLog()).includes(TOKEN), false);
  assert.equal(JSON.stringify(snapshot).includes(TOKEN), false);
});

test('the jira source resolves the unique candidate and keeps session.id stable across two reads (18u, 44f)', async (t) => {
  const broker = withBroker(t, { candidate: 'unique.snapshot.v1.json' });
  const first = await read('PROJ-1');
  const second = await read('PROJ-1');
  assert.equal(first.source.locator, 'PROJ-1/unique.snapshot.v1.json');
  assert.equal(first.session.title, 'PROJ-1: unique.snapshot.v1.json');
  assert.equal(first.session.id, second.session.id);
  assert.deepEqual(broker.readLog(), [['PROJ-1'], ['PROJ-1']]);
});

test('a broker failure becomes an adapter error that names the kind and the locator (18u, 18v, 18w, 26)', async (t) => {
  withBroker(t, { mode: 'fail', error: 'the ticket PROJ-9 is missing' });
  const error = await read('PROJ-1').then(() => null, error => error);
  assert.ok(error instanceof AdapterError);
  assert.match(error.message, /^jira: PROJ-1: the broker reported: the ticket PROJ-9 is missing$/);
  // Rules 26 and 29b: the error holds no credential.
  assert.equal(error.message.includes(TOKEN), false);
});

test('the jira source rejects malformed broker output and a non-zero exit (18w)', async (t) => {
  withBroker(t, { mode: 'not-json' });
  await assert.rejects(read('PROJ-1'), /jira: PROJ-1: the broker result is not JSON/);
  withBroker(t, { mode: 'array' });
  await assert.rejects(read('PROJ-1'), /jira: PROJ-1: the broker result is not a JSON object/);
  withBroker(t, { mode: 'wrong-type' });
  await assert.rejects(read('PROJ-1'), /field "issueKey" is a number/);
  withBroker(t, { mode: 'missing-field' });
  await assert.rejects(read('PROJ-1'), /field "attachmentName" is missing/);
  withBroker(t, { mode: 'nonzero' });
  await assert.rejects(read('PROJ-1'), /jira: PROJ-1: the broker exited with status 3/);
});

test('the jira source rejects a result that names another issue or attachment (18x, 4h)', async (t) => {
  withBroker(t, { mode: 'wrong-issue' });
  await assert.rejects(read('PROJ-1'), /broker issue key "OTHER-9" differs from the locator issue key/);
  withBroker(t, { mode: 'wrong-attachment' });
  await assert.rejects(read('PROJ-1/report.snapshot.v1.json'), /broker attachment name "other\.json" differs from the locator attachment name/);
  withBroker(t, { mode: 'bad-attachment' });
  await assert.rejects(read('PROJ-1'), /the attachment name must be a bare file name/);
});

test('the jira source stops a broker that does not exit and reports a timeout (29f, 29h)', async (t) => {
  assert.equal(TIMEOUT_MS, 60000);
  withBroker(t, { mode: 'hang' });
  // The test passes a short seam so the 60 s production value stays fixed.
  await assert.rejects(read('PROJ-1', { timeoutMs: 200 }), /jira: PROJ-1: the broker did not exit within 200 ms/);
});

test('the jira source starts a broker script through process.execPath (29i, 31d)', async (t) => {
  // The broker path ends in `.js` and in `.mjs`, so rule 29i applies. The
  // copies drop the shebang line: a broker that the adapter spawned directly
  // could not run, so a completed read proves that the adapter used
  // `process.execPath`. The `NODE_OPTIONS` preload stays unset, unlike the
  // binary-path tests above.
  const dir = mkdtempSync(join(tmpdir(), 'pi-jira-script-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // A `.js` copy needs a package.json that marks the directory as ESM.
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
  const source = readFileSync(fileURLToPath(FIXTURE), 'utf8').split('\n').slice(1).join('\n');
  const scripts = ['.js', '.mjs'].map(extension => {
    const path = join(dir, `broker${extension}`);
    writeFileSync(path, source);
    return path;
  });
  const contentPath = join(dir, 'content.json');
  writeFileSync(contentPath, JSON.stringify(contentFor()));
  // The binary-path tests above register `t.after` hooks per `withBroker`
  // call, and those hooks run in registration order. A test that calls
  // `withBroker` more than once can so leave a stale entry that points at a
  // removed directory. Clear every fake-broker entry, so the script runs with
  // only the two entries it needs.
  const previous = Object.fromEntries(['NODE_OPTIONS', ...Object.keys(process.env).filter(name => name.startsWith('PI_SHARE_FAKE_BROKER'))].map(name => [name, process.env[name]]));
  for (const name of Object.keys(previous)) delete process.env[name];
  process.env.PI_SHARE_FAKE_BROKER_MODE = 'ok';
  process.env.PI_SHARE_FAKE_BROKER_CONTENT = contentPath;
  t.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  });
  for (const broker of scripts) {
    const snapshot = await read('PROJ-1/report.snapshot.v1.json', { broker });
    assert.equal(snapshot.source.locator, 'PROJ-1/report.snapshot.v1.json', broker);
    assert.equal(snapshot.records[0].text, 'hello', broker);
  }
});

test('a source read gives the broker an empty standard input (29j, 31e)', async (t) => {
  const broker = withBroker(t, {});
  await read('PROJ-1/report.snapshot.v1.json');
  // The fake broker records what it received on standard input. A source read
  // must give it an empty standard input, so the log file exists and is empty.
  assert.equal(broker.readStdin(), '');
});

test('the jira source stops broker output above 21 MiB with no partial snapshot (18y, 8)', async (t) => {
  withBroker(t, { mode: 'huge' });
  await assert.rejects(read('PROJ-1'), new RegExp(`the broker output is larger than ${MAX_SNAPSHOT_BYTES} bytes`));
});

test('the jira source rejects content that is not a valid snapshot (11, 12, 12a, 16a, 18y)', async (t) => {
  withBroker(t, { content: contentFor(undefined, { version: 9 }) });
  await assert.rejects(read('PROJ-1'), /version is 9; this reader supports version 1/);
  withBroker(t, { content: { foo: 1 } });
  await assert.rejects(read('PROJ-1'), /version is missing; this reader supports version 1/);
  withBroker(t, { content: contentFor([{ id: 'r1', kind: 'user', timestamp: 1, text: 'x', signature: 'provider-signature' }]) });
  await assert.rejects(read('PROJ-1'), /field "signature"/);
  withBroker(t, { content: contentFor(undefined, { source: { kind: 'jira', locator: 'x' } }) });
  await assert.rejects(read('PROJ-1'), /source\.retrievedAt is missing/);
});

test('the jira source rejects duplicate record ids, an oversize record, and a record count over the limit (6, 6b, 8, 18y)', async (t) => {
  withBroker(t, { content: contentFor([
    { id: 'r1', kind: 'user', timestamp: 1, text: 'a' },
    { id: 'r1', kind: 'user', timestamp: 2, text: 'b' },
  ]) });
  await assert.rejects(read('PROJ-1'), /records\[1\] repeats the record id "r1"/);
  withBroker(t, { content: contentFor([{ id: 'big', kind: 'user', timestamp: 1, text: 'a'.repeat(129 * 1024) }]) });
  await assert.rejects(read('PROJ-1'), /the record limit is 131072/);
  withBroker(t, { content: contentFor(Array.from({ length: 10001 }, (_, index) => ({ id: `r${index}`, kind: 'user', timestamp: index, text: 'x' }))) });
  await assert.rejects(read('PROJ-1'), /holds 10001 records; this reader accepts 10000/);
});

test('the jira source rejects a locator that fails the issue key or the attachment name form (18t, 4h)', async () => {
  for (const locator of ['', 'proj-1', 'PROJ', 'PROJ-1/', 'PROJ-1/.', 'PROJ-1/..', 'PROJ-1/a/b', 'PROJ-1/a\\b']) {
    const error = await read(locator).then(() => null, error => error);
    assert.ok(error instanceof AdapterError, locator);
    assert.match(error.message, /issue key|bare file name/, locator);
  }
});

test('a missing broker path or site origin is an adapter error that starts no read (29e, 18z)', async () => {
  await assert.rejects(read('PROJ-1', { broker: join(tmpdir(), `pi-missing-broker-${Math.random()}`) }), /jira: PROJ-1: the broker cannot start/);
  await assert.rejects(read('PROJ-1', { broker: '' }), /jira: PROJ-1: the broker path is missing from configuration/);
  await assert.rejects(read('PROJ-1', { siteOrigin: undefined }), /jira: PROJ-1: the configured site origin is missing/);
});

test('the jira source returns created and updated equal to retrievedAt for empty content (5a, 18y)', async (t) => {
  withBroker(t, { content: contentFor([]) });
  const snapshot = await read('PROJ-1/report.snapshot.v1.json');
  assert.deepEqual(snapshot.records, []);
  assert.equal(snapshot.created, snapshot.source.retrievedAt);
  assert.equal(snapshot.updated, snapshot.source.retrievedAt);
});
