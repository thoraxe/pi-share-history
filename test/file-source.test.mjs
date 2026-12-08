import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AdapterError, KNOWN_KINDS, readSnapshot } from '../extension/adapters/file-source.mjs';
import { MAX_SNAPSHOT_BYTES } from '../extension/snapshot.mjs';

// Rule 40: a temporary source root that holds the snapshot files.
function sourceRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'pi-file-source-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function snapshotFor(locator, records = [{ id: 'r1', kind: 'user', timestamp: 1, text: 'hello' }], overrides = {}) {
  return {
    version: 1,
    session: { id: 'file-session', title: 'File session' },
    source: { kind: 'file', locator, retrievedAt: '2026-12-03T10:00:00.000Z' },
    created: '2026-12-03T09:00:00.000Z',
    updated: '2026-12-03T09:30:00.000Z',
    records,
    limits: { maxRecords: 10000, maxRecordBytes: 131072, maxBytes: 20971520 },
    ...overrides,
  };
}

const write = (root, name, value) => {
  writeFileSync(join(root, name), typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value));
  return name;
};

// Rule 40e: a read returns the session identity that the file holds, so two reads
// of one file agree.
test('the file source reads one snapshot and keeps the source fields (18k, 18n, 18q)', async (t) => {
  const root = sourceRoot(t);
  const name = write(root, 'session.snapshot.v1.json', snapshotFor('session.snapshot.v1.json'));
  const before = statSync(join(root, name));
  const first = await readSnapshot(name, { root });
  const second = await readSnapshot(name, { root });
  assert.equal(first.records[0].text, 'hello');
  assert.deepEqual(first.source, { kind: 'file', locator: name, retrievedAt: '2026-12-03T10:00:00.000Z' });
  assert.equal(first.session.id, second.session.id);
  // Rule 18n: the read writes nothing.
  const after = statSync(join(root, name));
  assert.equal(after.size, before.size);
  assert.equal(after.mtimeMs, before.mtimeMs);
});

test('the file source keeps the origin of a saved https or jira snapshot (18q, 40b)', async (t) => {
  const root = sourceRoot(t);
  assert.deepEqual(KNOWN_KINDS, ['share', 'https', 'jira', 'file']);
  for (const [kind, locator] of [['https', 'https://example.test/a.json'], ['jira', 'PROJ-1/result.json']]) {
    const name = write(root, `${kind}.json`, snapshotFor(locator, undefined, {
      source: { kind, locator, retrievedAt: '2026-12-03T10:00:00.000Z' },
    }));
    const read = await readSnapshot(name, { root });
    assert.equal(read.source.kind, kind);
    assert.equal(read.source.locator, locator);
    assert.equal(read.source.retrievedAt, '2026-12-03T10:00:00.000Z');
  }
});

test('the file source rejects a missing file, a directory, a wrong kind, and a wrong file locator (18m, 18q, 4d)', async (t) => {
  const root = sourceRoot(t);
  mkdirSync(join(root, 'folder'));
  write(root, 'other.json', snapshotFor('different.json'));
  write(root, 'share.json', snapshotFor('share.json', undefined, { source: { kind: 'share', locator: 'share.json', retrievedAt: '2026-12-03T10:00:00.000Z' } }));
  write(root, 'unknown.json', snapshotFor('unknown.json', undefined, { source: { kind: 'ftp', locator: 'unknown.json', retrievedAt: '2026-12-03T10:00:00.000Z' } }));

  await assert.rejects(readSnapshot('missing.json', { root }), /^AdapterError: file: missing\.json: the file is missing/);
  await assert.rejects(readSnapshot('folder', { root }), /folder: the locator is not a regular file/);
  // Rule 18q: a `file` snapshot names the file that was read.
  await assert.rejects(readSnapshot('other.json', { root }), /source locator "different\.json" differs from the file name/);
  // Rule 4d: an unknown kind is an unsupported-adapter error that names the kind.
  const unknown = await readSnapshot('unknown.json', { root }).then(() => null, error => error);
  assert.ok(unknown instanceof AdapterError);
  assert.match(unknown.message, /^ftp: unknown\.json: .*source kind is "ftp"/);
  // Rule 18q: the `share` kind is known to the adapter and the command rejects it.
  assert.equal((await readSnapshot('share.json', { root })).source.kind, 'share');
});

test('the file source rejects a directory path, an absolute path, and a home directory (4e, 18k)', async (t) => {
  const root = sourceRoot(t);
  write(root, 'a.json', snapshotFor('a.json'));
  for (const locator of ['', '.', '..', 'sub/a.json', 'a\\b.json', '~/a.json', join(root, 'a.json')]) {
    await assert.rejects(readSnapshot(locator, { root }), /bare file name with no directory/, JSON.stringify(locator));
  }
});

test('the file source rejects a body that is not UTF-8, not JSON, or not an object (18p)', async (t) => {
  const root = sourceRoot(t);
  write(root, 'utf8.json', Buffer.from([0x7b, 0xff, 0xfe, 0x7d]));
  write(root, 'json.json', '{ not json');
  write(root, 'array.json', '[]');
  write(root, 'string.json', '"text"');
  await assert.rejects(readSnapshot('utf8.json', { root }), /utf8\.json: the file is not UTF-8/);
  await assert.rejects(readSnapshot('json.json', { root }), /json\.json: the file is not JSON/);
  await assert.rejects(readSnapshot('array.json', { root }), /array\.json: the file is not a JSON object/);
  await assert.rejects(readSnapshot('string.json', { root }), /string\.json: the file is not a JSON object/);
});

test('the file source rejects a wrong version and a record field outside the allowlist (11, 12, 16a)', async (t) => {
  const root = sourceRoot(t);
  write(root, 'version.json', snapshotFor('version.json', undefined, { version: 9 }));
  write(root, 'field.json', snapshotFor('field.json', [{ id: 'r1', kind: 'user', timestamp: 1, text: 'x', signature: 's' }]));
  write(root, 'nested.json', snapshotFor('nested.json', undefined, { source: { kind: 'file', locator: 'nested.json' } }));
  await assert.rejects(readSnapshot('version.json', { root }), /version is 9.*supports version 1/);
  await assert.rejects(readSnapshot('field.json', { root }), /field "signature"/);
  await assert.rejects(readSnapshot('nested.json', { root }), /source\.retrievedAt is missing/);
});

// Rule 18o: an oversize file fails whole. The test creates a sparse file, so the
// size check runs without a 21 MiB write.
test('the file source stops an oversize file with no partial snapshot (18o)', async (t) => {
  const root = sourceRoot(t);
  write(root, 'large.json', '');
  truncateSync(join(root, 'large.json'), MAX_SNAPSHOT_BYTES + 1);
  await assert.rejects(readSnapshot('large.json', { root }), /larger than 22020096 bytes/);
});

// Rule 18l: the adapter resolves a symbolic link. Windows needs a privilege for
// this call, so the test skips when the platform refuses.
test('the file source follows a link inside the root and rejects one that leaves it (18l)', async (t) => {
  const root = sourceRoot(t);
  const outside = sourceRoot(t);
  write(root, 'inside.json', snapshotFor('link.json'));
  write(outside, 'outside.json', snapshotFor('outside.json'));
  try {
    symlinkSync(join(root, 'inside.json'), join(root, 'link.json'));
    symlinkSync(join(outside, 'outside.json'), join(root, 'escape.json'));
  } catch (error) {
    if (error.code === 'EPERM' || error.code === 'EACCES') return t.skip(`the platform refuses a symbolic link: ${error.code}`);
    throw error;
  }
  // The link keeps the requested file name, so the locator check uses `link.json`.
  const inside = await readSnapshot('link.json', { root });
  assert.equal(inside.source.locator, 'link.json');
  await assert.rejects(readSnapshot('escape.json', { root }), /escape\.json: the file resolves outside the source root/);
});

test('the file source reports a source root that is missing or relative (18k)', async (t) => {
  const root = sourceRoot(t);
  write(root, 'a.json', snapshotFor('a.json'));
  await assert.rejects(readSnapshot('a.json', {}), /source root is missing or is not an absolute path/);
  await assert.rejects(readSnapshot('a.json', { root: 'relative/dir' }), /source root is missing or is not an absolute path/);
});

// Rules 18r and 40f: the adapter keeps `session.id` from the file. It derives
// nothing, so an id that no source identity would produce survives the read.
test('the file source keeps session.id from the file (18r, 40f)', async (t) => {
  const root = sourceRoot(t);
  const name = write(root, 'kept.json', snapshotFor('kept.json', undefined, {
    session: { id: 'kept-from-file', title: 'Kept' },
  }));
  const read = await readSnapshot(name, { root });
  assert.equal(read.session.id, 'kept-from-file');
});
