import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AdapterError, TIMEOUT_MS, readSnapshot } from '../extension/adapters/https-source.mjs';
import { SNAPSHOT_MEDIA_TYPE, canonicalLocator } from '../extension/snapshot.mjs';

// Rules 38 and 38b: a local HTTPS endpoint with a committed certificate. The
// process trusts that certificate through the `ca` test seam. Production uses
// the default trust store, so only a certificate that verifies is accepted.
const tls = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'tls');
const trusted = readFileSync(join(tls, 'ca.pem'));
const serverOptions = { cert: readFileSync(join(tls, 'server.pem')), key: readFileSync(join(tls, 'server-key.pem')) };
const untrustedOptions = { cert: readFileSync(join(tls, 'other-server.pem')), key: readFileSync(join(tls, 'other-server-key.pem')) };

function snapshot(overrides = {}) {
  const locator = overrides.locator ?? 'https://127.0.0.1/fixture.json';
  return {
    version: 1,
    session: { id: 'session-1', title: 'Source session' },
    source: { kind: 'https', locator, retrievedAt: '2026-12-03T10:00:00.000Z' },
    created: '2026-12-03T09:00:00.000Z',
    updated: '2026-12-03T09:30:00.000Z',
    records: [{ id: 'message:user:1', kind: 'user', timestamp: 1764756000000, text: 'hello' }],
    limits: { maxRecords: 10000, maxRecordBytes: 131072, maxBytes: 20971520 },
    ...overrides.body,
  };
}

// Starts one HTTPS server on a loopback port. `handler` receives the request and
// a reply helper, so each test states only the response that it needs.
async function serve(handler, options = serverOptions) {
  const seen = [];
  const server = createServer(options, (req, res) => {
    seen.push({ method: req.method, url: req.url, headers: req.headers });
    handler(req, res, seen);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const locator = `https://127.0.0.1:${server.address().port}/fixture.json`;
  return { locator, seen, close: () => new Promise(resolve => server.close(resolve)) };
}

const send = (res, body, type = SNAPSHOT_MEDIA_TYPE, status = 200) => {
  res.writeHead(status, { 'Content-Type': type });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
};

test('the https source reads one snapshot with no credential and the snapshot media type (18d, 22, 38a)', async () => {
  const endpoint = await serve((req, res) => send(res, snapshot({ locator: endpoint.locator })));
  try {
    const read = await readSnapshot(endpoint.locator, { ca: trusted });
    assert.equal(read.records[0].text, 'hello');
    assert.equal(endpoint.seen.length, 1);
    const [request] = endpoint.seen;
    assert.equal(request.method, 'GET');
    assert.equal(request.headers.accept, SNAPSHOT_MEDIA_TYPE);
    assert.equal(request.headers.authorization, undefined);
    assert.equal(request.headers.cookie, undefined);
    assert.equal(request.headers['x-api-key'], undefined);
  } finally { await endpoint.close(); }
});

test('the https source rejects a transport failure, a non-200 status, and a non-JSON body (18f, 18i, 18j)', async () => {
  const endpoint = await serve((req, res, seen) => {
    if (seen.length === 1) return send(res, { error: 'no' }, 'application/json', 404);
    if (seen.length === 2) return send(res, 'not json');
    return send(res, [1, 2, 3]);
  });
  try {
    await assert.rejects(readSnapshot(endpoint.locator, { ca: trusted }), /https: .*response status is 404/);
    await assert.rejects(readSnapshot(endpoint.locator, { ca: trusted }), /not JSON/);
    await assert.rejects(readSnapshot(endpoint.locator, { ca: trusted }), /not a JSON object/);
  } finally { await endpoint.close(); }
  // Rule 18j: a request with no response is an adapter error.
  await assert.rejects(readSnapshot('https://127.0.0.1:1/fixture.json', { ca: trusted }), /https: https:\/\/127\.0\.0\.1:1\/fixture\.json: /);
});

test('the https source rejects a foreign media type, another source kind, and another locator (9a, 4d, 37e, 37g)', async () => {
  const endpoint = await serve((req, res, seen) => {
    if (seen.length === 1) return send(res, snapshot({ locator: endpoint.locator }), 'application/json');
    if (seen.length === 2) return send(res, snapshot({ locator: endpoint.locator, body: { source: { kind: 'jira', locator: endpoint.locator, retrievedAt: '2026-12-03T10:00:00.000Z' } } }));
    return send(res, snapshot({ locator: 'https://elsewhere.test/other.json' }));
  });
  try {
    await assert.rejects(readSnapshot(endpoint.locator, { ca: trusted }), /media type is application\/json/);
    await assert.rejects(readSnapshot(endpoint.locator, { ca: trusted }), /source kind is "jira"/);
    await assert.rejects(readSnapshot(endpoint.locator, { ca: trusted }), /source locator "https:\/\/elsewhere\.test\/other\.json" differs/);
  } finally { await endpoint.close(); }
});

test('the https source rejects an unknown snapshot version with no partial snapshot (11, 18g)', async () => {
  const endpoint = await serve((req, res) => send(res, snapshot({ locator: endpoint.locator, body: { version: 9 } })));
  try {
    await assert.rejects(readSnapshot(endpoint.locator, { ca: trusted }), /version is 9.*supports version 1/);
  } finally { await endpoint.close(); }
});

test('the https source rejects a record field outside the allowlist and names the field (16a)', async () => {
  const records = [{ id: 'r', kind: 'user', timestamp: 1, text: 'x', signature: 'provider-signature' }];
  const endpoint = await serve((req, res) => send(res, snapshot({ locator: endpoint.locator, body: { records } })));
  try {
    await assert.rejects(readSnapshot(endpoint.locator, { ca: trusted }), /field "signature"/);
  } finally { await endpoint.close(); }
});

test('the https source stops a response body above 21 MiB (18g)', async () => {
  const endpoint = await serve((req, res) => {
    // Larger than the 21 MiB cap. The adapter destroys the response and fails whole.
    res.writeHead(200, { 'Content-Type': SNAPSHOT_MEDIA_TYPE });
    const chunk = Buffer.alloc(1024 * 1024, 32);
    for (let at = 0; at < 22; at++) res.write(chunk);
    res.end();
  });
  try {
    await assert.rejects(readSnapshot(endpoint.locator, { ca: trusted }), /larger than 22020096 bytes/);
  } finally { await endpoint.close(); }
});

test('the https source stops the request after 5 seconds and reports a timeout (18h)', async () => {
  assert.equal(TIMEOUT_MS, 5000);
  const endpoint = await serve(() => { /* never replies */ });
  try {
    // The test passes a short seam so the 5 s production value stays fixed.
    await assert.rejects(readSnapshot(endpoint.locator, { ca: trusted, timeoutMs: 50 }), /https: .*did not finish within 50 ms/);
  } finally { await endpoint.close(); }
});

test('the https source rejects a certificate that does not verify (18j, 38b, 38c)', async () => {
  const endpoint = await serve((req, res) => send(res, snapshot({ locator: endpoint.locator })), untrustedOptions);
  try {
    // The trusted CA does not sign this endpoint certificate.
    const error = await readSnapshot(endpoint.locator, { ca: trusted }).then(() => null, error => error);
    assert.ok(error instanceof AdapterError);
    assert.match(error.message, /certificate|self[- ]signed|unable to verify/i);
  } finally { await endpoint.close(); }
});

test('the https source rejects plain HTTP even on loopback, and follows no redirect (18e, 24)', async () => {
  await assert.rejects(readSnapshot('http://127.0.0.1:9080/fixture.json'), /must use the https scheme/);
  const endpoint = await serve((req, res) => {
    res.writeHead(302, { Location: 'https://elsewhere.test/fixture.json' });
    res.end();
  });
  try {
    await assert.rejects(readSnapshot(endpoint.locator, { ca: trusted }), /https: .*response status is 302/);
  } finally { await endpoint.close(); }
});

test('a locator that fails canonicalization puts no credential or query into the error (26)', async () => {
  for (const locator of ['https://user:secret@example.test/a.json', 'https://example.test/a.json?token=secret', 'https://example.test/a.json#secret', 'not a url']) {
    const error = await readSnapshot(locator).then(() => null, error => error);
    assert.ok(error instanceof AdapterError, locator);
    assert.equal(error.message.includes('secret'), false, locator);
    assert.equal(error.locator.includes('secret'), false, locator);
  }
});

test('an adapter error names the adapter kind and the locator and holds no credential (26)', async () => {
  const endpoint = await serve((req, res) => send(res, {}, 'application/json', 500));
  try {
    const error = await readSnapshot(endpoint.locator, { ca: trusted }).then(() => null, error => error);
    assert.ok(error instanceof AdapterError);
    assert.match(error.message, /^https: https:\/\/127\.0\.0\.1:\d+\/fixture\.json: /);
  } finally { await endpoint.close(); }
});

test('a canonical locator round-trips through the adapter (4g)', () => {
  assert.equal(canonicalLocator('HTTPS://127.0.0.1:443/fixture.json'), 'https://127.0.0.1/fixture.json');
});
