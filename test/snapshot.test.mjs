import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_RECORDS, SNAPSHOT_MEDIA_TYPE, SnapshotError, assertMediaType, canonicalLocator, mediaTypeOf, printable, validateSnapshot,
} from '../extension/snapshot.mjs';

// A valid snapshot `v1` with one record. Tests change one field at a time so a
// failure names the rule that the change exercises.
function snapshot(overrides = {}) {
  return {
    version: 1,
    session: { id: 'session-1', title: 'A source session' },
    source: { kind: 'https', locator: 'https://example.test/snapshots/a.json', retrievedAt: '2026-12-03T10:00:00.000Z' },
    created: '2026-12-03T09:00:00.000Z',
    updated: '2026-12-03T09:30:00.000Z',
    records: [{ id: 'message:user:1', kind: 'user', timestamp: 1764756000000, text: 'hello' }],
    limits: { maxRecords: 10000, maxRecordBytes: 131072, maxBytes: 20971520 },
    ...overrides,
  };
}

test('snapshot v1 accepts a well formed document and ignores an unknown top-level field (1, 13)', () => {
  const value = snapshot({ extra: 'ignored' });
  assert.equal(validateSnapshot(value), value);
});

test('snapshot v1 rejects a missing or unknown version and names both versions (11)', () => {
  assert.throws(() => validateSnapshot(snapshot({ version: 2 })), /version is 2.*supports version 1/);
  assert.throws(() => validateSnapshot(snapshot({ version: '1' })), /version is "1".*supports version 1/);
  const { version, ...missing } = snapshot();
  assert.throws(() => validateSnapshot(missing), /version is missing.*supports version 1/);
});

test('snapshot v1 rejects a missing top-level field or a wrong top-level type and names the field (12)', () => {
  for (const field of ['session', 'source', 'created', 'updated', 'records', 'limits']) {
    const missing = snapshot();
    delete missing[field];
    assert.throws(() => validateSnapshot(missing), new RegExp(`${field} is missing`), field);
  }
  assert.throws(() => validateSnapshot(snapshot({ records: {} })), /records is a object; it must be an array/);
  assert.throws(() => validateSnapshot(snapshot({ created: 5 })), /created is a number; it must be a string/);
});

test('snapshot v1 rejects a missing nested field or a wrong nested type and names the field (12a)', () => {
  assert.throws(() => validateSnapshot(snapshot({ session: { id: 's' } })), /session\.title is missing/);
  assert.throws(() => validateSnapshot(snapshot({ session: { id: 7, title: 't' } })), /session\.id is a number/);
  const source = { kind: 'https', locator: 'https://example.test/a.json', retrievedAt: '2026-12-03T10:00:00.000Z' };
  assert.throws(() => validateSnapshot(snapshot({ source: { ...source, kind: 1 } })), /source\.kind is a number/);
  assert.throws(() => validateSnapshot(snapshot({ source: { ...source, locator: null } })), /source\.locator is a object/);
  assert.throws(() => validateSnapshot(snapshot({ source: { ...source, retrievedAt: undefined } })), /source\.retrievedAt is missing/);
});

test('snapshot v1 rejects a limits object with a missing field or a wrong type (14)', () => {
  assert.throws(() => validateSnapshot(snapshot({ limits: { maxRecords: 1, maxBytes: 1 } })), /limits\.maxRecordBytes is missing/);
  assert.throws(() => validateSnapshot(snapshot({ limits: { maxRecords: '1', maxRecordBytes: 1, maxBytes: 1 } })), /limits\.maxRecords is a string/);
});

test('a snapshot applies its own record limit and never the limits values (6, 7a, 14)', () => {
  const records = Array.from({ length: MAX_RECORDS + 1 }, (_, index) => ({ id: `r${index}`, kind: 'user', timestamp: index, text: 'x' }));
  assert.throws(() => validateSnapshot(snapshot({ records, limits: { maxRecords: 1, maxRecordBytes: 131072, maxBytes: 20971520 } })), new RegExp(`holds ${MAX_RECORDS + 1} records.*accepts ${MAX_RECORDS}`));
  // A larger maxRecords in the document does not raise the reader limit.
  const single = snapshot({ limits: { maxRecords: 1, maxRecordBytes: 131072, maxBytes: 20971520 } });
  assert.equal(validateSnapshot(single).records.length, 1);
});

test('a reader rejects a record field outside the allowlist and names it (2, 16a)', () => {
  const record = { id: 'r', kind: 'user', timestamp: 1, text: 'x', signature: 'secret' };
  assert.throws(() => validateSnapshot(snapshot({ records: [record] })), /field "signature".*not in the record allowlist/);
});

test('a reader rejects a record without id, kind, or a numeric timestamp (1, 6a)', () => {
  assert.throws(() => validateSnapshot(snapshot({ records: [{ kind: 'user', timestamp: 1 }] })), /records\[0\]\.id is missing/);
  assert.throws(() => validateSnapshot(snapshot({ records: [{ id: 'r', timestamp: 1 }] })), /records\[0\]\.kind is missing/);
  assert.throws(() => validateSnapshot(snapshot({ records: [{ id: 'r', kind: 'user', timestamp: '1' }] })), /records\[0\]\.timestamp is a string/);
  assert.throws(() => validateSnapshot(snapshot({ records: [{ id: 'x'.repeat(201), kind: 'user', timestamp: 1 }] })), /id holds 201 characters/);
});

test('an empty records array is a valid snapshot (5a, 6)', () => {
  assert.deepEqual(validateSnapshot(snapshot({ records: [] })).records, []);
});

test('the media type comparison ignores parameters and case (9a)', () => {
  assert.equal(mediaTypeOf('application/vnd.pi-share.snapshot.v1+json; charset=utf-8'), SNAPSHOT_MEDIA_TYPE);
  assert.equal(mediaTypeOf('Application/VND.Pi-Share.Snapshot.V1+Json'), SNAPSHOT_MEDIA_TYPE);
  assert.doesNotThrow(() => assertMediaType('application/vnd.pi-share.snapshot.v1+json'));
  assert.throws(() => assertMediaType('application/json'), /media type is application\/json/);
  assert.throws(() => assertMediaType(undefined), /media type is missing/);
});

test('a remote value in an error is clamped and holds no control character (18d, 26)', () => {
  const value = printable('line\n'.repeat(100));
  assert.equal(value.includes('\n'), false);
  assert.equal(value.length, 201);
  assert.equal(printable('short'), 'short');
});

test('the https locator canonical form is lower case, holds no default port, and rejects query, fragment, and user info (4g)', () => {
  assert.equal(canonicalLocator('HTTPS://Example.Test:443/a/b.json'), 'https://example.test/a/b.json');
  assert.equal(canonicalLocator('https://example.test:8443/a.json'), 'https://example.test:8443/a.json');
  assert.throws(() => canonicalLocator('http://example.test/a.json'), /must use the https scheme/);
  assert.throws(() => canonicalLocator('http://localhost:9080/a.json'), /must use the https scheme/);
  assert.throws(() => canonicalLocator('https://user:key@example.test/a.json'), /must not hold user info/);
  assert.throws(() => canonicalLocator('https://example.test/a.json?token=x'), /must not hold a query string/);
  assert.throws(() => canonicalLocator('https://example.test/a.json#part'), /must not hold a fragment/);
  assert.throws(() => canonicalLocator('not a url'), /not an absolute URL/);
  assert.throws(() => canonicalLocator('https://'), /not an absolute URL/);
  assert.ok(new SnapshotError('x') instanceof Error);
});
