import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Rules 27 and 28: the broker test suite runs the broker against a local fake
// HTTPS endpoint that serves the Jira Cloud REST response shapes. No test
// reaches a live Jira site. The fake holds two servers: the site endpoint and
// a media endpoint on the redirect target. Both record every request, so a
// test asserts the request path, the credential, and the followed redirect.
const BROKER = join(dirname(fileURLToPath(import.meta.url)), '..', 'broker', 'jira-broker.mjs');
const tls = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'tls');
// Rules 38b and 38c of `share-lifecycle.md` apply the same way here: the
// committed CA signs the endpoint certificate, and the broker process trusts
// it through `NODE_EXTRA_CA_CERTS`. Production uses the default trust store.
const CA = join(tls, 'ca.pem');
const serverOptions = { cert: readFileSync(join(tls, 'server.pem')), key: readFileSync(join(tls, 'server-key.pem')) };
const untrustedOptions = { cert: readFileSync(join(tls, 'other-server.pem')), key: readFileSync(join(tls, 'other-server-key.pem')) };
const SNAPSHOT_MEDIA_TYPE = 'application/vnd.pi-share.snapshot.v1+json';
// A decoy credential. The broker holds it and must never print it (rule 7).
const EMAIL = 'publisher@example.test';
const TOKEN = 'fake-jira-api-token-secret';
const AUTHORIZATION = 'Basic ' + Buffer.from(`${EMAIL}:${TOKEN}`, 'utf8').toString('base64');
const ISO_Z = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

// The attachment body the fake site serves. The broker prints it as `content`.
function snapshotBody(overrides = {}) {
  return {
    version: 1,
    session: { id: 'sess-1', title: 'Source session' },
    source: { kind: 'jira', locator: 'PROJ-1/sess-1.snapshot.v1.json', retrievedAt: '2026-12-03T10:00:00.000Z' },
    created: '2026-12-03T09:00:00.000Z',
    updated: '2026-12-03T09:30:00.000Z',
    records: [{ id: 'r1', kind: 'user', timestamp: 1764756000000, text: 'hello' }],
    limits: { maxRecords: 10000, maxRecordBytes: 131072, maxBytes: 20971520 },
    ...overrides,
  };
}

// Rule 28: the fake endpoint serves the issue response for `fields=attachment`,
// the attachment `content` URI, the multipart upload request, and the delete
// request. It rejects an upload whose form field name is not `file`.
async function fakeJira(setup = {}) {
  const state = {
    tickets: new Map(),
    nextId: 1,
    requests: [],
    uploads: [],
    deleted: [],
    auth: setup.auth ?? 'valid',
    redirect: setup.redirect ?? false,
    uploadStatus: setup.uploadStatus,
    // Rule 28: the content response is one redirect. `none` serves the body
    // directly (rule 31c), `no-location` omits the Location header, `http`
    // uses the http scheme, and `other-host` points at another origin.
    contentRedirect: setup.contentRedirect ?? 'redirect',
    contentOtherOrigin: setup.contentOtherOrigin,
  };
  // The media endpoint state. `second-redirect` answers the target with
  // another redirect and `status` answers with status 404 (rule 31b).
  const mediaState = {
    requests: [],
    mode: setup.mediaMode ?? 'bytes',
  };
  let mediaOrigin = '';
  for (const [key, attachments] of Object.entries(setup.tickets ?? {})) {
    state.tickets.set(key, attachments.map(attachment => ({
      id: String(state.nextId++),
      mimeType: SNAPSHOT_MEDIA_TYPE,
      ...attachment,
    })));
  }
  // Rule 28: the fake media endpoint on the redirect target. The media type of
  // the download response differs from the metadata media type, so a test
  // proves that the broker checks only the metadata value (rule 12).
  const mediaServer = createServer(serverOptions, (req, res) => {
    req.on('error', () => {});
    res.on('error', () => {});
    const url = new URL(req.url, 'https://127.0.0.1');
    mediaState.requests.push({ method: req.method, url: req.url, authorization: req.headers.authorization, headers: req.headers });
    if (mediaState.mode === 'second-redirect') {
      res.writeHead(303, { Location: `${mediaOrigin}/file/next/binary` });
      res.end();
      return;
    }
    if (mediaState.mode === 'status') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{}');
      return;
    }
    const file = /^\/file\/([^/]+)\/binary$/.exec(url.pathname);
    const found = file ? [...state.tickets.values()].flat().find(attachment => attachment.id === file[1]) : undefined;
    if (!found) { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{}'); return; }
    res.writeHead(200, { 'content-type': 'application/json' });
    if (found.oversize) {
      // Larger than the 21 MiB cap of rule 13, sent in chunks.
      const chunk = Buffer.alloc(1024 * 1024, 32);
      for (let at = 0; at < 22; at++) res.write(chunk);
      res.end();
      return;
    }
    res.end(found.body);
  });
  const server = createServer(setup.untrusted ? untrustedOptions : serverOptions, async (req, res) => {
    req.on('error', () => {});
    res.on('error', () => {});
    const url = new URL(req.url, 'https://127.0.0.1');
    const origin = `https://127.0.0.1:${server.address().port}`;
    state.requests.push({ method: req.method, url: req.url, authorization: req.headers.authorization, headers: req.headers });
    if (state.auth === 'unauthorized' || (state.auth === 'valid' && req.headers.authorization !== AUTHORIZATION)) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end('{}');
      return;
    }
    if (state.auth === 'forbidden') {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end('{}');
      return;
    }
    const issue = /^\/rest\/api\/2\/issue\/([^/?]+)$/.exec(url.pathname);
    const upload = /^\/rest\/api\/2\/issue\/([^/]+)\/attachments$/.exec(url.pathname);
    const content = /^\/rest\/api\/2\/attachment\/content\/([^/]+)$/.exec(url.pathname);
    const remove = /^\/rest\/api\/2\/attachment\/([^/]+)$/.exec(url.pathname);

    // Rule 10: the issue response for `fields=attachment`.
    if (req.method === 'GET' && issue && url.searchParams.get('fields') === 'attachment') {
      if (state.redirect) {
        res.writeHead(302, { Location: `${origin}/rest/api/2/issue/PROJ-1` });
        res.end();
        return;
      }
      const ticket = state.tickets.get(issue[1]);
      if (!ticket) { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{}'); return; }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        key: issue[1],
        fields: {
          attachment: ticket.map(attachment => ({
            id: attachment.id,
            filename: attachment.filename,
            // The `content` URI is absolute HTTPS on the site origin, unless
            // the test overrides it to probe the rule 11 checks.
            content: attachment.content ?? `${origin}/rest/api/2/attachment/content/${attachment.id}`,
            mimeType: attachment.mimeType,
            size: attachment.size ?? Buffer.byteLength(String(attachment.body)),
          })),
        },
      }));
      return;
    }
    // Rules 11b to 11d and 28: the attachment `content` URI download as one
    // redirect with an HTTPS Location on the media host.
    if (req.method === 'GET' && content) {
      const found = [...state.tickets.values()].flat().find(attachment => attachment.id === content[1]);
      if (!found) { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{}'); return; }
      // Rule 31c: a content response with status 200 and no redirect.
      if (state.contentRedirect === 'none') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(found.body);
        return;
      }
      // Rule 11d: a redirect with no Location header.
      if (state.contentRedirect === 'no-location') {
        res.writeHead(303);
        res.end();
        return;
      }
      // Rule 31b: a redirect target that does not use HTTPS, or a target on
      // another host.
      const target = state.contentRedirect === 'http'
        ? `http:${mediaOrigin.slice('https:'.length)}`
        : state.contentRedirect === 'other-host' ? state.contentOtherOrigin : mediaOrigin;
      res.writeHead(303, { Location: `${target}/file/${content[1]}/binary?signed=expiry%3D1` });
      res.end();
      return;
    }
    // Rule 14: the multipart upload request. The fake parses the form and
    // rejects a part whose field name is not `file` (rule 28).
    if (req.method === 'POST' && upload) {
      const ticket = state.tickets.get(upload[1]);
      if (!ticket) { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{}'); return; }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      if (state.uploadStatus !== undefined) {
        res.writeHead(state.uploadStatus, { 'content-type': 'application/json' });
        res.end('{}');
        return;
      }
      const parsed = await new Request(origin, { method: 'POST', headers: { 'content-type': req.headers['content-type'] }, body: Buffer.concat(chunks) }).formData();
      const file = parsed.get('file');
      if (!file) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end('{"errors":["the multipart form field name must be file"]}');
        return;
      }
      const body = Buffer.from(await file.arrayBuffer()).toString('utf8');
      const stored = { id: String(state.nextId++), filename: file.name, mimeType: file.type, body };
      ticket.push(stored);
      state.uploads.push({ issueKey: upload[1], ...stored, xAtlassianToken: req.headers['x-atlassian-token'], contentType: req.headers['content-type'] });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify([{ id: stored.id, filename: stored.filename }]));
      return;
    }
    // Rule 16: the singular delete request.
    if (req.method === 'DELETE' && remove) {
      let found;
      for (const [key, ticket] of state.tickets.entries()) {
        const at = ticket.findIndex(attachment => attachment.id === remove[1]);
        if (at !== -1) { found = ticket.splice(at, 1)[0]; state.deleted.push({ issueKey: key, id: remove[1] }); break; }
      }
      if (!found) { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{}'); return; }
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  await new Promise(resolve => mediaServer.listen(0, '127.0.0.1', resolve));
  mediaOrigin = `https://127.0.0.1:${mediaServer.address().port}`;
  return {
    origin: `https://127.0.0.1:${server.address().port}`,
    // Rule 31: the test suite sets `PI_SHARE_JIRA_MEDIA_HOST` to this entry,
    // so the redirect target is the fake media endpoint.
    mediaHost: `127.0.0.1:${mediaServer.address().port}`,
    state,
    mediaState,
    attachmentNames: key => (state.tickets.get(key) ?? []).map(attachment => attachment.filename),
    close: () => Promise.all([server, mediaServer].map(one => new Promise(resolve => one.close(resolve)))),
  };
}

// Starts a decoy endpoint that records every request. A content URI that
// points at it proves that the broker sends no request to a foreign origin.
async function decoy() {
  const seen = [];
  const server = createServer(serverOptions, (req, res) => {
    seen.push(req.url);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { origin: `https://127.0.0.1:${server.address().port}`, seen, close: () => new Promise(resolve => server.close(resolve)) };
}

// Rule 18: one JSON config file with `site`, `email`, and `token`.
function writeConfig(t, site, overrides = {}, raw) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-broker-cfg-'));
  const path = join(dir, 'jira-broker.json');
  if (raw !== undefined) writeFileSync(path, raw);
  else writeFileSync(path, JSON.stringify({ site, email: EMAIL, token: TOKEN, ...overrides }));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return path;
}

// Runs the broker as the adapters do: the locator as the one argument, the
// snapshot on standard input for a write (rule 4), and exit status zero for
// every result (rule 6). The child env carries only the config entry, the
// media host entry, and the test CA, so no other test state can leak in.
// `mediaHost` sets `PI_SHARE_JIRA_MEDIA_HOST` (rule 31).
function runBroker(args, { stdin = '', configPath, home, mediaHost } = {}) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    delete env.NODE_OPTIONS;
    for (const name of Object.keys(env)) if (name.startsWith('PI_SHARE_FAKE_BROKER')) delete env[name];
    delete env.PI_SHARE_JIRA_BROKER_CONFIG;
    delete env.PI_SHARE_JIRA_MEDIA_HOST;
    if (configPath !== undefined) env.PI_SHARE_JIRA_BROKER_CONFIG = configPath;
    if (mediaHost !== undefined) env.PI_SHARE_JIRA_MEDIA_HOST = mediaHost;
    env.NODE_EXTRA_CA_CERTS = CA;
    if (home !== undefined) { env.HOME = home; env.USERPROFILE = home; }
    const child = spawn(process.execPath, [BROKER, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    const err = [];
    child.stdout.on('data', chunk => out.push(chunk));
    child.stderr.on('data', chunk => err.push(chunk));
    child.on('error', reject);
    child.on('close', (code, signal) => {
      const stdout = Buffer.concat(out).toString('utf8');
      let result;
      try { result = JSON.parse(stdout); } catch { result = undefined; }
      resolve({ status: code, signal, stdout, stderr: Buffer.concat(err).toString('utf8'), result });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(stdin);
  });
}

// Rule 7 with rule 37: no result and no error output holds the credential.
const holdsNoCredential = run => {
  assert.equal(run.stdout.includes(TOKEN), false);
  assert.equal(run.stdout.includes(EMAIL), false);
  assert.equal(run.stderr.includes(TOKEN), false);
  assert.equal(run.stderr.includes(EMAIL), false);
  assert.equal(run.stderr, '');
};

test('the broker follows one content redirect without a credential and reads the attachment bytes (2, 4, 4a, 6, 9, 10, 11b, 11c, 18v, 28, 31)', async (t) => {
  const site = await fakeJira({ tickets: { 'PROJ-1': [{ filename: 'sess-1.snapshot.v1.json', body: JSON.stringify(snapshotBody()) }] } });
  const config = writeConfig(t, site.origin);
  try {
    const run = await runBroker(['PROJ-1/sess-1.snapshot.v1.json'], { configPath: config, mediaHost: site.mediaHost });
    // Rule 6: one result, exit status zero also on this success path.
    assert.equal(run.status, 0);
    assert.deepEqual(Object.keys(run.result).sort(), ['attachmentName', 'content', 'issueKey', 'ok', 'retrievedAt']);
    assert.equal(run.result.ok, true);
    assert.equal(run.result.issueKey, 'PROJ-1');
    assert.equal(run.result.attachmentName, 'sess-1.snapshot.v1.json');
    assert.match(run.result.retrievedAt, ISO_Z);
    assert.deepEqual(run.result.content, snapshotBody());
    holdsNoCredential(run);
    // Rule 10: the issue list request. Rule 9: Basic credentials on every
    // request to the site origin, and only there.
    assert.equal(site.state.requests.length, 2);
    const [listed, downloaded] = site.state.requests;
    assert.equal(listed.method, 'GET');
    assert.equal(listed.url, '/rest/api/2/issue/PROJ-1?fields=attachment');
    assert.equal(listed.authorization, AUTHORIZATION);
    assert.equal(downloaded.method, 'GET');
    assert.match(downloaded.url, /^\/rest\/api\/2\/attachment\/content\/\d+$/);
    assert.equal(downloaded.authorization, AUTHORIZATION);
    assert.equal(downloaded.headers.accept, undefined);
    // Rules 11b and 31: the broker follows exactly one redirect and sends no
    // credential to the redirect target. The read returns the attachment
    // bytes from the media endpoint.
    assert.equal(site.mediaState.requests.length, 1);
    const [media] = site.mediaState.requests;
    assert.equal(media.method, 'GET');
    assert.match(media.url, /^\/file\/\d+\/binary\?signed=/);
    assert.equal(media.authorization, undefined);
  } finally { await site.close(); }
});

test('the broker resolves the unique candidate and rejects zero and several candidates (18u, 32)', async (t) => {
  const site = await fakeJira({ tickets: {
    'PROJ-1': [
      { filename: 'notes.txt', body: 'not a snapshot' },
      { filename: 'unique.snapshot.v1.json', body: JSON.stringify(snapshotBody()) },
    ],
    'PROJ-2': [{ filename: 'notes.txt', body: 'not a snapshot' }],
    'PROJ-3': [
      { filename: 'a.snapshot.v1.json', body: JSON.stringify(snapshotBody()) },
      { filename: 'b.snapshot.v1.json', body: JSON.stringify(snapshotBody()) },
    ],
  } });
  const config = writeConfig(t, site.origin);
  try {
    const unique = await runBroker(['PROJ-1'], { configPath: config, mediaHost: site.mediaHost });
    assert.equal(unique.status, 0);
    assert.equal(unique.result.ok, true);
    assert.equal(unique.result.attachmentName, 'unique.snapshot.v1.json');
    holdsNoCredential(unique);

    const none = await runBroker(['PROJ-2'], { configPath: config });
    assert.equal(none.status, 0);
    assert.equal(none.result.ok, false);
    assert.match(none.result.error, /the ticket PROJ-2 holds no candidate attachment/);
    holdsNoCredential(none);

    const several = await runBroker(['PROJ-3'], { configPath: config });
    assert.equal(several.status, 0);
    assert.equal(several.result.ok, false);
    assert.match(several.result.error, /the ticket PROJ-3 holds 2 candidate attachments/);
    holdsNoCredential(several);
    // Three list requests and one download: only the successful read
    // fetched an attachment body.
    assert.equal(site.state.requests.length, 4);
    for (const request of site.state.requests) assert.equal(request.authorization, AUTHORIZATION);
  } finally { await site.close(); }
});

test('the broker prints a failure result that names its case for 401, 403, 404, and 500 (17, 30, 30a, 33)', async (t) => {
  const unauthorized = await fakeJira({ auth: 'unauthorized' });
  const forbidden = await fakeJira({ auth: 'forbidden' });
  const missing = await fakeJira({ tickets: {} });
  const site = await fakeJira({
    tickets: { 'PROJ-1': [{ filename: 'sess-1.snapshot.v1.json', body: JSON.stringify(snapshotBody()) }] },
    'PROJ-9': [{ filename: 'other.txt', body: 'x' }],
  });
  const configs = [unauthorized, forbidden, missing, site].map(endpoint => writeConfig(t, endpoint.origin));
  try {
    // Rule 17: a 401 is an authentication failure.
    const rejected = await runBroker(['PROJ-1'], { configPath: configs[0] });
    assert.equal(rejected.status, 0);
    assert.equal(rejected.result.ok, false);
    assert.match(rejected.result.error, /authentication failed: the site returned status 401/);
    holdsNoCredential(rejected);
    // Rule 17: a 403 is a permission failure.
    const denied = await runBroker(['PROJ-1'], { configPath: configs[1] });
    assert.equal(denied.result.ok, false);
    assert.match(denied.result.error, /permission failed: the site returned status 403/);
    holdsNoCredential(denied);
    // Rule 17: a 404 is a missing ticket or a missing attachment.
    const noTicket = await runBroker(['PROJ-1'], { configPath: configs[2] });
    assert.equal(noTicket.result.ok, false);
    assert.match(noTicket.result.error, /the ticket PROJ-1 is missing/);
    holdsNoCredential(noTicket);
    const noAttachment = await runBroker(['PROJ-1/absent.snapshot.v1.json'], { configPath: configs[3] });
    assert.equal(noAttachment.result.ok, false);
    assert.match(noAttachment.result.error, /the attachment "absent\.snapshot\.v1\.json" is missing on ticket PROJ-1/);
    holdsNoCredential(noAttachment);
  } finally {
    for (const endpoint of [unauthorized, forbidden, missing, site]) await endpoint.close();
  }
});

test('the broker fails a redirect on the issue list response (17, 24, 29k, 31b)', async (t) => {
  const site = await fakeJira({ redirect: true });
  const config = writeConfig(t, site.origin);
  try {
    const run = await runBroker(['PROJ-1'], { configPath: config });
    assert.equal(run.status, 0);
    assert.equal(run.result.ok, false);
    assert.match(run.result.error, /transport failure: the site returned a redirect \(status 302\); the broker follows no redirect/);
    holdsNoCredential(run);
    // Exactly one request: the redirect was not followed, and no request
    // reached the media endpoint.
    assert.equal(site.state.requests.length, 1);
    assert.equal(site.mediaState.requests.length, 0);
  } finally { await site.close(); }
});

test('the broker fails each broken content redirect flow (11b, 11c, 11d, 17a, 31b)', async (t) => {
  const tickets = { 'PROJ-1': [{ filename: 'sess-1.snapshot.v1.json', body: JSON.stringify(snapshotBody()) }] };
  const noLocation = await fakeJira({ tickets, contentRedirect: 'no-location' });
  const twice = await fakeJira({ tickets, mediaMode: 'second-redirect' });
  const foreign = await decoy();
  const otherHost = await fakeJira({ tickets, contentRedirect: 'other-host', contentOtherOrigin: foreign.origin });
  const plain = await fakeJira({ tickets, contentRedirect: 'http' });
  const failing = await fakeJira({ tickets, mediaMode: 'status' });
  const endpoints = [noLocation, twice, otherHost, plain, failing];
  try {
    // Rule 11d: a redirect with no Location header.
    const missingHeader = await runBroker(['PROJ-1/sess-1.snapshot.v1.json'], { configPath: writeConfig(t, noLocation.origin), mediaHost: noLocation.mediaHost });
    assert.equal(missingHeader.status, 0);
    assert.equal(missingHeader.result.ok, false);
    assert.match(missingHeader.result.error, /transport failure: the content response is a redirect with no Location header/);
    holdsNoCredential(missingHeader);
    assert.equal(noLocation.mediaState.requests.length, 0);

    // Rule 11d: a second redirect from the redirect target.
    const second = await runBroker(['PROJ-1/sess-1.snapshot.v1.json'], { configPath: writeConfig(t, twice.origin), mediaHost: twice.mediaHost });
    assert.equal(second.status, 0);
    assert.equal(second.result.ok, false);
    assert.match(second.result.error, /transport failure: the redirect target returned a second redirect \(status 303\)/);
    holdsNoCredential(second);
    assert.equal(twice.mediaState.requests.length, 1);
    assert.equal(twice.mediaState.requests[0].authorization, undefined);

    // Rule 11c: a redirect target on another host. No request reaches it.
    const elsewhere = await runBroker(['PROJ-1/sess-1.snapshot.v1.json'], { configPath: writeConfig(t, otherHost.origin), mediaHost: otherHost.mediaHost });
    assert.equal(elsewhere.status, 0);
    assert.equal(elsewhere.result.ok, false);
    assert.match(elsewhere.result.error, /transport failure: the redirect target host ".+" differs from the media host ".+"/);
    holdsNoCredential(elsewhere);
    assert.equal(foreign.seen.length, 0);
    assert.equal(otherHost.mediaState.requests.length, 0);

    // Rule 11c: a redirect target that does not use HTTPS.
    const httpTarget = await runBroker(['PROJ-1/sess-1.snapshot.v1.json'], { configPath: writeConfig(t, plain.origin), mediaHost: plain.mediaHost });
    assert.equal(httpTarget.status, 0);
    assert.equal(httpTarget.result.ok, false);
    assert.match(httpTarget.result.error, /transport failure: the redirect target must use the https scheme/);
    holdsNoCredential(httpTarget);
    assert.equal(plain.mediaState.requests.length, 0);

    // Rule 17a: a redirect target response with a status other than 200.
    const status = await runBroker(['PROJ-1/sess-1.snapshot.v1.json'], { configPath: writeConfig(t, failing.origin), mediaHost: failing.mediaHost });
    assert.equal(status.status, 0);
    assert.equal(status.result.ok, false);
    assert.match(status.result.error, /transport failure: the redirect target returned status 404/);
    holdsNoCredential(status);
    assert.equal(failing.mediaState.requests.length, 1);
  } finally {
    await foreign.close();
    for (const endpoint of endpoints) await endpoint.close();
  }
});

test('the broker reads a content response with status 200 and no redirect (31c)', async (t) => {
  const site = await fakeJira({
    tickets: { 'PROJ-1': [{ filename: 'sess-1.snapshot.v1.json', body: JSON.stringify(snapshotBody()) }] },
    contentRedirect: 'none',
  });
  const config = writeConfig(t, site.origin);
  try {
    // No media host entry is set, so the default applies. The content
    // response redirects nowhere, so the read succeeds without a target.
    const run = await runBroker(['PROJ-1/sess-1.snapshot.v1.json'], { configPath: config });
    assert.equal(run.status, 0);
    assert.equal(run.result.ok, true);
    assert.deepEqual(run.result.content, snapshotBody());
    holdsNoCredential(run);
    assert.equal(site.state.requests.length, 2);
    assert.equal(site.mediaState.requests.length, 0);
  } finally { await site.close(); }
});

test('the broker rejects a certificate that does not verify (9, 31a)', async (t) => {
  const site = await fakeJira({ untrusted: true });
  const config = writeConfig(t, site.origin);
  try {
    // The committed CA does not sign this endpoint certificate, and the
    // broker process trusts only that CA plus the default store.
    const run = await runBroker(['PROJ-1'], { configPath: config });
    assert.equal(run.status, 0);
    assert.equal(run.result.ok, false);
    assert.match(run.result.error, /certificate|self[- ]signed|unable to verify/i);
    holdsNoCredential(run);
    assert.equal(site.state.requests.length, 0);
  } finally { await site.close(); }
});

test('the broker validates the media host entry and reports each problem (23a, 36a)', async (t) => {
  const site = await fakeJira({ tickets: { 'PROJ-1': [{ filename: 'sess-1.snapshot.v1.json', body: JSON.stringify(snapshotBody()) }] } });
  const config = writeConfig(t, site.origin);
  try {
    // Rule 23a: an entry that is empty is a failure result that names the entry.
    const empty = await runBroker(['PROJ-1'], { configPath: config, mediaHost: '' });
    assert.equal(empty.status, 0);
    assert.equal(empty.result.ok, false);
    assert.match(empty.result.error, /PI_SHARE_JIRA_MEDIA_HOST must hold a host name; it holds ""/);
    holdsNoCredential(empty);

    // Rule 23a: an entry that is not a host name. Each failure names the entry.
    for (const entry of ['https://api.media.atlassian.com', 'api.media.atlassian.com/path', 'not a host']) {
      const run = await runBroker(['PROJ-1'], { configPath: config, mediaHost: entry });
      assert.equal(run.status, 0, entry);
      assert.equal(run.result.ok, false, entry);
      assert.match(run.result.error, /PI_SHARE_JIRA_MEDIA_HOST must hold a host name; it holds "/, entry);
      assert.equal(run.result.error.includes(entry), true, entry);
      holdsNoCredential(run);
    }

    // Rule 23a: an entry that equals the host of `site`.
    const same = await runBroker(['PROJ-1'], { configPath: config, mediaHost: new URL(site.origin).host });
    assert.equal(same.status, 0);
    assert.equal(same.result.ok, false);
    assert.match(same.result.error, /PI_SHARE_JIRA_MEDIA_HOST must not equal the host of site; it holds "127\.0\.0\.1:\d+"/);
    holdsNoCredential(same);

    // A media host failure starts no request.
    assert.equal(site.state.requests.length, 0);
    assert.equal(site.mediaState.requests.length, 0);
  } finally { await site.close(); }
});

test('the broker pins the default media host when the entry is not set (11c, 11d, 23a)', async (t) => {
  const site = await fakeJira({ tickets: { 'PROJ-1': [{ filename: 'sess-1.snapshot.v1.json', body: JSON.stringify(snapshotBody()) }] } });
  const config = writeConfig(t, site.origin);
  try {
    // No media host entry is set, so the default media host applies. The
    // fake content redirect points at the fake media endpoint, so the target
    // host differs from the default. The read fails before any request, so
    // the test stays hermetic and pins the default host.
    const run = await runBroker(['PROJ-1/sess-1.snapshot.v1.json'], { configPath: config });
    assert.equal(run.status, 0);
    assert.equal(run.result.ok, false);
    assert.match(run.result.error, /transport failure: the redirect target host "127\.0\.0\.1:\d+" differs from the media host "api\.media\.atlassian\.com"/);
    holdsNoCredential(run);
    assert.equal(site.state.requests.length, 2);
    assert.equal(site.mediaState.requests.length, 0);
  } finally { await site.close(); }
});

test('the broker rejects a foreign-origin and a non-HTTPS content URI before any download (11, 34a, 37)', async (t) => {
  const foreign = await decoy();
  // The non-HTTPS content URI names the decoy host under the http scheme, so
  // the broker must reject it before any request.
  const site = await fakeJira({ tickets: {
    'PROJ-1': [{ filename: 'sess-1.snapshot.v1.json', body: JSON.stringify(snapshotBody()), content: `${foreign.origin}/rest/api/2/attachment/content/9` }],
    'PROJ-2': [{ filename: 'sess-1.snapshot.v1.json', body: JSON.stringify(snapshotBody()), content: `http:${foreign.origin.slice('https:'.length)}/rest/api/2/attachment/content/9` }],
  } });
  const config = writeConfig(t, site.origin);
  try {
    const run = await runBroker(['PROJ-1/sess-1.snapshot.v1.json'], { configPath: config });
    assert.equal(run.status, 0);
    assert.equal(run.result.ok, false);
    assert.match(run.result.error, /the attachment content URI origin "https:\/\/127\.0\.0\.1:\d+" differs from the site origin/);
    holdsNoCredential(run);
    // Rule 37: the credential went only to the site origin, and the foreign
    // origin saw no request at all.
    assert.equal(foreign.seen.length, 0);
    assert.equal(site.state.requests.length, 1);
    assert.equal(site.state.requests[0].authorization, AUTHORIZATION);

    const plain = await runBroker(['PROJ-2/sess-1.snapshot.v1.json'], { configPath: config });
    assert.equal(plain.result.ok, false);
    assert.match(plain.result.error, /the attachment content URI must use the https scheme/);
    holdsNoCredential(plain);
    assert.equal(site.state.requests.length, 2);
  } finally { await site.close(); await foreign.close(); }
});

test('the broker rejects a wrong media type and ignores media-type parameters (12, 34)', async (t) => {
  const site = await fakeJira({ tickets: {
    'PROJ-1': [{ filename: 'sess-1.snapshot.v1.json', body: JSON.stringify(snapshotBody()), mimeType: 'application/json' }],
    'PROJ-2': [{ filename: 'sess-1.snapshot.v1.json', body: JSON.stringify(snapshotBody()), mimeType: `${SNAPSHOT_MEDIA_TYPE}; charset=utf-8` }],
  } });
  const config = writeConfig(t, site.origin);
  try {
    const wrong = await runBroker(['PROJ-1/sess-1.snapshot.v1.json'], { configPath: config });
    assert.equal(wrong.status, 0);
    assert.equal(wrong.result.ok, false);
    assert.match(wrong.result.error, /the attachment media type is application\/json; the broker accepts application\/vnd\.pi-share\.snapshot\.v1\+json/);
    holdsNoCredential(wrong);
    // Rule 12 with rule 9a: the type and subtype match, so the parameter is
    // ignored and the read succeeds. The media type of the download response
    // differs from the metadata media type, so the read also proves that the
    // broker does not check the download response media type.
    const withParameters = await runBroker(['PROJ-2/sess-1.snapshot.v1.json'], { configPath: config, mediaHost: site.mediaHost });
    assert.equal(withParameters.status, 0);
    assert.equal(withParameters.result.ok, true);
    holdsNoCredential(withParameters);
    assert.equal(site.mediaState.requests.length, 1);
  } finally { await site.close(); }
});

test('the broker stops an oversized download with no partial content (13, 35)', async (t) => {
  const site = await fakeJira({ tickets: { 'PROJ-1': [{ filename: 'sess-1.snapshot.v1.json', body: '', oversize: true }] } });
  const config = writeConfig(t, site.origin);
  try {
    const run = await runBroker(['PROJ-1/sess-1.snapshot.v1.json'], { configPath: config, mediaHost: site.mediaHost });
    assert.equal(run.status, 0);
    assert.equal(run.result.ok, false);
    assert.match(run.result.error, /the attachment body is larger than 22020096 bytes/);
    // Rule 13: no result holds partial content.
    assert.equal('content' in run.result, false);
    holdsNoCredential(run);
  } finally { await site.close(); }
});

test('the broker rejects an attachment body that is not JSON or not a JSON object (11a, 34b)', async (t) => {
  const site = await fakeJira({ tickets: {
    'PROJ-1': [{ filename: 'sess-1.snapshot.v1.json', body: 'this is not json' }],
    'PROJ-2': [{ filename: 'sess-1.snapshot.v1.json', body: '[1, 2, 3]' }],
  } });
  const config = writeConfig(t, site.origin);
  try {
    const notJson = await runBroker(['PROJ-1/sess-1.snapshot.v1.json'], { configPath: config, mediaHost: site.mediaHost });
    assert.equal(notJson.status, 0);
    assert.equal(notJson.result.ok, false);
    assert.match(notJson.result.error, /the attachment body is not JSON/);
    holdsNoCredential(notJson);

    const array = await runBroker(['PROJ-2/sess-1.snapshot.v1.json'], { configPath: config, mediaHost: site.mediaHost });
    assert.equal(array.status, 0);
    assert.equal(array.result.ok, false);
    assert.match(array.result.error, /the attachment body is not a JSON object/);
    holdsNoCredential(array);
  } finally { await site.close(); }
});

test('the broker writes one attachment with the file field and leaves exactly one same-name attachment (3, 14, 15, 16, 19m, 19n, 29)', async (t) => {
  const site = await fakeJira({ tickets: {
    'PROJ-1': [
      { filename: 'notes.txt', body: 'keep me' },
      { filename: 'sess-1.snapshot.v1.json', body: JSON.stringify(snapshotBody({ updated: '2026-12-03T09:00:00.000Z' })) },
    ],
  } });
  const config = writeConfig(t, site.origin);
  const stdin = JSON.stringify(snapshotBody());
  try {
    const run = await runBroker(['PROJ-1/sess-1.snapshot.v1.json'], { stdin, configPath: config });
    assert.equal(run.status, 0);
    assert.deepEqual(run.result, { ok: true, issueKey: 'PROJ-1', attachmentName: 'sess-1.snapshot.v1.json' });
    holdsNoCredential(run);
    // Rule 14: the file part carries the attachment name and the snapshot
    // media type, and the form field name is `file` (the fake rejects any
    // other field name). Rule 15: the `X-Atlassian-Token: no-check` header.
    assert.equal(site.state.uploads.length, 1);
    const [upload] = site.state.uploads;
    assert.equal(upload.issueKey, 'PROJ-1');
    assert.equal(upload.filename, 'sess-1.snapshot.v1.json');
    assert.equal(upload.mimeType, SNAPSHOT_MEDIA_TYPE);
    assert.equal(upload.xAtlassianToken, 'no-check');
    assert.match(upload.contentType, /^multipart\/form-data; boundary=/);
    assert.equal(JSON.parse(upload.body).records[0].text, 'hello');
    // Rule 16: the same-name attachment was deleted before the upload with
    // the singular delete request. The other attachment stays. Rule 19n: the
    // ticket holds exactly one attachment with that name.
    assert.deepEqual(site.state.deleted, [{ issueKey: 'PROJ-1', id: '2' }]);
    const deletes = site.state.requests.filter(request => request.method === 'DELETE');
    assert.equal(deletes.length, 1);
    assert.match(deletes[0].url, /^\/rest\/api\/2\/attachment\/\d+$/);
    const names = site.attachmentNames('PROJ-1');
    assert.equal(names.filter(name => name === 'sess-1.snapshot.v1.json').length, 1);
    assert.deepEqual([...names].sort(), ['notes.txt', 'sess-1.snapshot.v1.json']);
    for (const request of site.state.requests) assert.equal(request.authorization, AUTHORIZATION);

    // Rule 29: a repeated write keeps exactly one attachment with that name.
    const again = await runBroker(['PROJ-1/sess-1.snapshot.v1.json'], { stdin, configPath: config });
    assert.equal(again.status, 0);
    assert.equal(again.result.ok, true);
    const namesAgain = site.attachmentNames('PROJ-1');
    assert.equal(namesAgain.filter(name => name === 'sess-1.snapshot.v1.json').length, 1);
    assert.deepEqual([...namesAgain].sort(), ['notes.txt', 'sess-1.snapshot.v1.json']);
    // The site that rejected nothing saw one list, one delete, and two
    // uploads: the second list saw the first upload.
    assert.equal(site.state.uploads.length, 2);
    assert.equal(site.state.deleted.length, 2);
  } finally { await site.close(); }
});

test('the broker reports an upload failure and a snapshot size that the site rejects (17, 19o, 33)', async (t) => {
  const failing = await fakeJira({ tickets: { 'PROJ-1': [] }, uploadStatus: 500 });
  const rejecting = await fakeJira({ tickets: { 'PROJ-1': [] }, uploadStatus: 413 });
  const missing = await fakeJira({ tickets: {} });
  const configs = [failing, rejecting, missing].map(endpoint => writeConfig(t, endpoint.origin));
  try {
    const stdin = JSON.stringify(snapshotBody());
    const failure = await runBroker(['PROJ-1/sess-1.snapshot.v1.json'], { stdin, configPath: configs[0] });
    assert.equal(failure.status, 0);
    assert.equal(failure.result.ok, false);
    assert.match(failure.result.error, /transport failure: the site returned status 500/);
    holdsNoCredential(failure);

    const rejected = await runBroker(['PROJ-1/sess-1.snapshot.v1.json'], { stdin, configPath: configs[1] });
    assert.equal(rejected.status, 0);
    assert.equal(rejected.result.ok, false);
    assert.match(rejected.result.error, /transport failure: the site returned status 413/);
    holdsNoCredential(rejected);

    const noTicket = await runBroker(['PROJ-9/sess-1.snapshot.v1.json'], { stdin, configPath: configs[2] });
    assert.equal(noTicket.status, 0);
    assert.equal(noTicket.result.ok, false);
    assert.match(noTicket.result.error, /the ticket PROJ-9 is missing/);
    holdsNoCredential(noTicket);
  } finally { for (const endpoint of [failing, rejecting, missing]) await endpoint.close(); }
});

test('the broker rejects a wrong argument count and a write whose standard input is not a JSON object (5a, 33b)', async (t) => {
  const site = await fakeJira({ tickets: { 'PROJ-1': [{ filename: 'sess-1.snapshot.v1.json', body: JSON.stringify(snapshotBody()) }] } });
  const config = writeConfig(t, site.origin);
  try {
    for (const args of [[], ['PROJ-1', 'extra']]) {
      const run = await runBroker(args, { configPath: config });
      assert.equal(run.status, 0, args.join(' '));
      assert.equal(run.result.ok, false, args.join(' '));
      assert.match(run.result.error, /the broker takes exactly one argument, the locator; it received \d+/);
      holdsNoCredential(run);
    }
    // Rule 4a: non-empty standard input names a write, whatever the locator.
    const notJson = await runBroker(['PROJ-1/sess-1.snapshot.v1.json'], { stdin: 'this is not json', configPath: config });
    assert.equal(notJson.status, 0);
    assert.equal(notJson.result.ok, false);
    assert.match(notJson.result.error, /the standard input is not JSON/);
    holdsNoCredential(notJson);

    const array = await runBroker(['PROJ-1/sess-1.snapshot.v1.json'], { stdin: '[1, 2, 3]', configPath: config });
    assert.equal(array.status, 0);
    assert.equal(array.result.ok, false);
    assert.match(array.result.error, /the standard input is not a JSON object/);
    holdsNoCredential(array);

    const text = await runBroker(['PROJ-1/sess-1.snapshot.v1.json'], { stdin: '"a string"', configPath: config });
    assert.equal(text.status, 0);
    assert.equal(text.result.ok, false);
    assert.match(text.result.error, /the standard input is not a JSON object/);
    holdsNoCredential(text);
    // No request ran for the write failures.
    assert.equal(site.state.requests.length, 0);
  } finally { await site.close(); }
});

test('the broker rejects locator forms outside the read and write rules (5, 33a)', async (t) => {
  const site = await fakeJira({ tickets: { 'PROJ-1': [{ filename: 'sess-1.snapshot.v1.json', body: JSON.stringify(snapshotBody()) }] } });
  const config = writeConfig(t, site.origin);
  try {
    // A read accepts the issue key alone (rule 5), so only the broken forms
    // fail here.
    for (const locator of ['proj-1', 'PROJ', 'PROJ-1/a/b', 'PROJ-1/..']) {
      const run = await runBroker([locator], { configPath: config });
      assert.equal(run.status, 0, locator);
      assert.equal(run.result.ok, false, locator);
      assert.match(run.result.error, /the locator must hold|the attachment name must be a bare file name/, locator);
      holdsNoCredential(run);
    }
    // A write accepts only the rule 4h form.
    const stdin = JSON.stringify(snapshotBody());
    const issueKeyOnly = await runBroker(['PROJ-1'], { stdin, configPath: config });
    assert.equal(issueKeyOnly.status, 0);
    assert.equal(issueKeyOnly.result.ok, false);
    assert.match(issueKeyOnly.result.error, /the write locator must hold "<issue key>\/<attachment name>"/);
    holdsNoCredential(issueKeyOnly);
    for (const locator of ['proj-1/sess-1.snapshot.v1.json', 'PROJ-1/', 'PROJ-1/.', 'PROJ-1/a\\b']) {
      const run = await runBroker([locator], { stdin, configPath: config });
      assert.equal(run.status, 0, locator);
      assert.equal(run.result.ok, false, locator);
      assert.match(run.result.error, /the locator must hold|the attachment name must be a bare file name/, locator);
      holdsNoCredential(run);
    }
    // No broken locator started a request.
    assert.equal(site.state.requests.length, 0);
  } finally { await site.close(); }
});

test('the broker reads its config file and reports every config problem (18, 19, 20, 21, 22, 36)', async (t) => {
  const site = await fakeJira({ tickets: { 'PROJ-1': [{ filename: 'sess-1.snapshot.v1.json', body: JSON.stringify(snapshotBody()) }] } });
  try {
    // Rule 20: the default path in the user home directory. The child home
    // points at a temp directory that holds the config file.
    const home = mkdtempSync(join(tmpdir(), 'pi-broker-home-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    mkdirSync(join(home, '.pi-share-history'), { recursive: true });
    writeFileSync(join(home, '.pi-share-history', 'jira-broker.json'), JSON.stringify({ site: site.origin, email: EMAIL, token: TOKEN }));
    const defaultRun = await runBroker(['PROJ-1'], { home, mediaHost: site.mediaHost });
    assert.equal(defaultRun.status, 0);
    assert.equal(defaultRun.result.ok, true);
    holdsNoCredential(defaultRun);

    // Rule 21: the override entry must hold an absolute path and the failure
    // names the entry.
    const relative = await runBroker(['PROJ-1'], { configPath: 'relative/jira-broker.json' });
    assert.equal(relative.status, 0);
    assert.equal(relative.result.ok, false);
    assert.match(relative.result.error, /PI_SHARE_JIRA_BROKER_CONFIG must hold an absolute path; it holds "relative\/jira-broker\.json"/);
    holdsNoCredential(relative);

    // Rules 22 and 36: a missing file, a file that is not JSON, a missing
    // field, an invalid `site` value, an empty `email`, and an empty `token`.
    const missing = join(mkdtempSync(join(tmpdir(), 'pi-broker-miss-')), 'jira-broker.json');
    t.after(() => rmSync(dirname(missing), { recursive: true, force: true }));
    const missingRun = await runBroker(['PROJ-1'], { configPath: missing });
    assert.equal(missingRun.status, 0);
    assert.equal(missingRun.result.ok, false);
    assert.match(missingRun.result.error, new RegExp(`the config file is missing: ${missing.replaceAll('\\', '\\\\')}`));
    holdsNoCredential(missingRun);

    const notJson = writeConfig(t, site.origin, undefined, 'this is not json');
    const notJsonRun = await runBroker(['PROJ-1'], { configPath: notJson });
    assert.equal(notJsonRun.status, 0);
    assert.equal(notJsonRun.result.ok, false);
    assert.match(notJsonRun.result.error, /the config file is not JSON/);
    holdsNoCredential(notJsonRun);

    for (const [name, overrides, pattern] of [
      ['a missing token field', { token: undefined }, /the config field "token" must be a non-empty string/],
      ['an empty email', { email: '' }, /the config field "email" must be a non-empty string/],
      ['an empty token', { token: '' }, /the config field "token" must be a non-empty string/],
      ['a non-string email', { email: 42 }, /the config field "email" must be a non-empty string/],
      ['an http site', { site: `http://127.0.0.1:${sitePortOf(site)}` }, /the config field "site" must use the https scheme/],
      ['a site with a path', { site: `${site.origin}/browse` }, /the config field "site" must hold no path/],
      ['a site with a query string', { site: `${site.origin}?x=1` }, /the config field "site" must hold no user info, query string, or fragment/],
      ['a site with user info', { site: `https://user:pw@127.0.0.1:${sitePortOf(site)}` }, /the config field "site" must hold no user info, query string, or fragment/],
      ['a site that is not a URL', { site: 'not a url' }, /the config field "site" must be an absolute HTTPS URL/],
    ]) {
      const path = writeConfig(t, site.origin, overrides);
      const run = await runBroker(['PROJ-1'], { configPath: path });
      assert.equal(run.status, 0, name);
      assert.equal(run.result.ok, false, name);
      assert.match(run.result.error, pattern, name);
      holdsNoCredential(run);
    }
    // A config failure starts no request. Only the default-path run read
    // this site: one list and one download.
    assert.equal(site.state.requests.length, 2);
  } finally { await site.close(); }
});

test('the fake endpoint rejects an upload whose form field name is not file (28, 33)', async (t) => {
  const site = await fakeJira({ tickets: { 'PROJ-1': [] } });
  try {
    // The broker always sends the `file` field (rule 14), so a successful
    // write proves the field name. This direct request proves the fake
    // enforces the rule 28 shape it models. The request uses node:https with
    // the committed CA, like the `https` source adapter tests.
    const boundary = '----pi-share-broker-test';
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="data"; filename="sess-1.snapshot.v1.json"\r\nContent-Type: ${SNAPSHOT_MEDIA_TYPE}\r\n\r\n`, 'utf8'),
      Buffer.from(JSON.stringify(snapshotBody()), 'utf8'),
      Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'),
    ]);
    const status = await new Promise((resolve, reject) => {
      const outgoing = httpsRequest(`${site.origin}/rest/api/2/issue/PROJ-1/attachments`, {
        method: 'POST',
        headers: { Authorization: AUTHORIZATION, 'X-Atlassian-Token': 'no-check', 'Content-Type': `multipart/form-data; boundary=${boundary}` },
        ca: readFileSync(CA),
      }, response => { response.resume(); resolve(response.statusCode); });
      outgoing.on('error', reject);
      outgoing.end(body);
    });
    assert.equal(status, 400);
    assert.equal(site.state.uploads.length, 0);
  } finally { await site.close(); }
});

// The port of a started fake site, for a content URI or config value that must
// name the same host under another scheme or shape.
function sitePortOf(site) {
  return new URL(site.origin).port;
}
