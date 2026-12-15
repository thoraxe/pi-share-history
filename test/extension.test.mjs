import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import extension, { continueSource, piHasBuiltInShare, shareIdFromArgument } from '../extension/index.ts';
import { messageRecord, toolRecord } from '../extension/records.mjs';
import { __testTrust } from '../extension/adapters/https-source.mjs';
import { __testTimeout } from '../extension/adapters/jira-source.mjs';
import { __testTimeout as __testWriteTimeout } from '../extension/adapters/jira-destination.mjs';
import { createService } from '../server/index.mjs';

const suffix = '\n[truncated by pi-share-history]';
const SNAPSHOT_TYPE = 'application/vnd.pi-share.snapshot.v1+json';
// Rule 38b: the test process trusts the committed certificate of the local HTTPS
// endpoint. Production uses the default trust store, so only a verified
// certificate is accepted.
const tlsDir = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'tls');
__testTrust.ca = readFileSync(join(tlsDir, 'ca.pem'), 'utf8');
const tlsOptions = { cert: readFileSync(join(tlsDir, 'server.pem')), key: readFileSync(join(tlsDir, 'server-key.pem')) };

// A snapshot v1 with the given records. Each test changes only what it exercises.
function snapshotFor(locator, records, overrides = {}) {
  return {
    version: 1,
    session: { id: 'snapshot-session', title: 'Snapshot session' },
    source: { kind: 'https', locator, retrievedAt: '2026-12-03T10:00:00.000Z' },
    created: '2026-12-03T09:00:00.000Z',
    updated: '2026-12-03T09:30:00.000Z',
    records,
    limits: { maxRecords: 10000, maxRecordBytes: 131072, maxBytes: 20971520 },
    ...overrides,
  };
}

// Starts a local HTTPS endpoint for the `url` kind. Rule 38: tests never use a
// public URL. `handler` gets the request and a JSON reply helper.
async function serveSnapshot(handler) {
  const seen = [];
  const server = createHttpsServer(tlsOptions, (req, res) => {
    seen.push({ method: req.method, url: req.url, headers: req.headers });
    handler(req, res, { seen, json: (body, type = SNAPSHOT_TYPE, status = 200) => { res.writeHead(status, { 'Content-Type': type }); res.end(JSON.stringify(body)); } });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const locator = `https://127.0.0.1:${server.address().port}/snapshot.json`;
  return { locator, seen, close: () => new Promise(resolve => server.close(resolve)) };
}
const IMPORT = 'pi-share-history-import-v1';
const OWNER = 'pi-share-history-owner-v1';

// Rules 39 and 40: a temporary source root that holds the snapshot files. The
// helper restores PI_SHARE_FILE_ROOT and removes the root after each test.
function fileSnapshot(locator, records = [{ id: 'r1', kind: 'user', timestamp: 1, text: 'hello' }], overrides = {}) {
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
async function withFileRoot(run, configure = root => root) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-file-root-'));
  const previous = process.env.PI_SHARE_FILE_ROOT;
  process.env.PI_SHARE_FILE_ROOT = configure(dir);
  try { await run(dir); }
  finally {
    if (previous === undefined) delete process.env.PI_SHARE_FILE_ROOT; else process.env.PI_SHARE_FILE_ROOT = previous;
    rmSync(dir, { recursive: true, force: true });
  }
}

// Rules 44 to 44d: the fake broker replaces a live Jira instance. The helper
// configures the Jira site, the broker path, and the fake broker behavior,
// then restores every entry after the test. The tests start the fake through
// `process.execPath` with `NODE_OPTIONS=--import`, so one shell-free spawn
// works on every platform (rule 29f).
const JIRA_FIXTURE = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'jira-broker.mjs')).href;
const JIRA_SITE = 'https://jira.example.test';
const JIRA_TOKEN = 'fake-broker-token-secret';
const JIRA_ENV = ['PI_SHARE_JIRA_SITE', 'PI_SHARE_JIRA_BROKER', 'NODE_OPTIONS', 'PI_SHARE_FAKE_BROKER_MODE', 'PI_SHARE_FAKE_BROKER_FLOW', 'PI_SHARE_FAKE_BROKER_CONTENT', 'PI_SHARE_FAKE_BROKER_CANDIDATE', 'PI_SHARE_FAKE_BROKER_ERROR', 'PI_SHARE_FAKE_BROKER_LOG', 'PI_SHARE_FAKE_BROKER_STORE', 'PI_SHARE_FAKE_BROKER_TOKEN'];

// The attachment body the fake broker returns. The adapter rebuilds the
// session and the source from the broker result, so these fields are ignored.
function jiraContent(records = [{ id: 'r1', kind: 'user', timestamp: 1, text: 'hello' }], overrides = {}) {
  return {
    version: 1,
    session: { id: 'jira-content', title: 'Jira content' },
    source: { kind: 'jira', locator: 'ignored', retrievedAt: '2026-12-03T10:00:00.000Z' },
    created: '2026-12-03T09:00:00.000Z',
    updated: '2026-12-03T09:30:00.000Z',
    records,
    limits: { maxRecords: 10000, maxRecordBytes: 131072, maxBytes: 20971520 },
    ...overrides,
  };
}
async function withJira(setup, run) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-jira-'));
  const contentPath = join(dir, 'content.json');
  writeFileSync(contentPath, JSON.stringify(setup.content ?? jiraContent()));
  const log = join(dir, 'broker.log');
  // The write flow records each pushed snapshot on the fake ticket, and a
  // later read resolves the attachment from it, so a push and an import share
  // one fake ticket (rule 46).
  const store = join(dir, 'store.json');
  const previous = new Map(JIRA_ENV.map(name => [name, process.env[name]]));
  process.env.PI_SHARE_JIRA_SITE = JIRA_SITE;
  process.env.PI_SHARE_JIRA_BROKER = process.execPath;
  process.env.NODE_OPTIONS = `--import ${JIRA_FIXTURE}`;
  process.env.PI_SHARE_FAKE_BROKER_MODE = setup.mode ?? 'ok';
  process.env.PI_SHARE_FAKE_BROKER_FLOW = setup.flow ?? 'read';
  process.env.PI_SHARE_FAKE_BROKER_CONTENT = contentPath;
  process.env.PI_SHARE_FAKE_BROKER_LOG = log;
  process.env.PI_SHARE_FAKE_BROKER_TOKEN = JIRA_TOKEN;
  if (setup.store) process.env.PI_SHARE_FAKE_BROKER_STORE = store;
  if (setup.candidate !== undefined) process.env.PI_SHARE_FAKE_BROKER_CANDIDATE = setup.candidate;
  if (setup.error !== undefined) process.env.PI_SHARE_FAKE_BROKER_ERROR = setup.error;
  try {
    await run({
      log,
      store,
      brokerStarted: () => existsSync(log),
      readBrokerLog: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : []),
      readStore: () => (existsSync(store) ? JSON.parse(readFileSync(store, 'utf8')) : {}),
    });
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

// Creates one share and stores its records through the public API, so a test can
// hand the extension a real source share. The service accepts 200 records per
// request, so a large share arrives in several batches.
async function publishShare(base, key, records, options = {}) {
  const share = await fetch(base + '/api/shares', {
    method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: options.title ?? 'source session' }),
  });
  if (!share.ok) throw new Error(`Could not create the source share: ${share.status} ${await share.text()}`);
  const created = await share.json();
  for (let at = 0; at < records.length; at += 200) {
    const batch = records.slice(at, at + 200);
    const stored = await fetch(`${base}/api/shares/${created.id}/records`, {
      method: 'POST', headers: { Authorization: `Bearer ${created.ownerKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ records: batch, live: Boolean(options.live), draft: options.draft }),
    });
    if (!stored.ok) throw new Error(`Could not store source records: ${stored.status} ${await stored.text()}`);
  }
  return created;
}
// Runs the extension against a real service over a fixed branch and hands the
// live hooks to the test body. Pi rebuilds the extension for a replacement
// session, so `newSession` boots a second fake instance with its own branch.
async function withExtensionSession(branch, run, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-ext-'));
  const key = 'extension-test-team-key-at-least-24-characters';
  const service = createService({ dataDir: dir, uploadKey: key, publicUrl: 'http://localhost:9080', ...options.service });
  await new Promise(resolve => service.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${service.server.address().port}`;
  const previous = { url: process.env.PI_SHARE_URL, key: process.env.PI_SHARE_KEY };
  process.env.PI_SHARE_URL = base; process.env.PI_SHARE_KEY = key;
  const sessions = [];
  const current = () => sessions.at(-1);
  // Rules 36a: the fake supplies a new-session action, message append, custom
  // entry append, and an idle wait.
  async function boot(entries) {
    const session = { entries, hooks: new Map(), command: undefined, notifications: [], statuses: [], confirms: [], idle: true, waited: false, sent: [] };
    const pi = {
      on: (name, handler) => session.hooks.set(name, handler),
      registerCommand: (_name, options) => { session.command = options.handler; },
      appendEntry: (customType, data) => entries.push({ type: 'custom', customType, data }),
    };
    const ui = {
      setStatus: (_id, text) => session.statuses.push(text),
      // Rule 45e: the fake records the confirmation text, so a test can assert
      // that a confirmation names the issue key and the attachment name.
      confirm: async (...args) => { session.confirms.push(args); return options.confirm ? options.confirm(session) : true; },
      notify: (text, level) => session.notifications.push({ text, level }),
    };
    const newSession = async ({ setup, withSession } = {}) => {
      // `beforeReplace` sees the state that the extension leaves before Pi tears
      // the old session down, so a test can prove the order of rule 25b.
      await options.beforeReplace?.(session);
      await session.hooks.get('session_shutdown')?.({}, ctx);
      const replacement = [];
      const ready = await boot(replacement);
      await setup?.({
        appendCustomEntry: (customType, data) => replacement.push({ type: 'custom', customType, data }),
        appendMessage: message => replacement.push({ type: 'message', message }),
        appendCustomMessageEntry: (customType, content, display, details) => replacement.push({ type: 'custom_message', customType, content, display, details }),
      });
      await withSession?.(ready.ctx);
      return { cancelled: false };
    };
    const ctx = {
      cwd: '/tmp/project',
      sessionManager: { getBranch: () => entries, getSessionId: () => options.sessionId ?? 'ext-session-1' },
      ui,
      isIdle: () => session.idle,
      waitForIdle: () => { session.waited = true; return options.waitForIdle ? options.waitForIdle(session) : Promise.resolve(); },
      newSession,
      // Rule 33b: a replacement context can reach the agent, so the fake records
      // any turn that the import starts.
      sendUserMessage: text => session.sent.push(text),
      sendMessage: message => session.sent.push(message),
    };
    session.ctx = ctx;
    sessions.push(session);
    await extension(pi);
    await session.hooks.get('session_start')({}, ctx);
    return session;
  }
  try {
    await boot([...branch]);
    await run({
      base, key, sessions, current,
      get ctx() { return current().ctx; },
      get hooks() { return current().hooks; },
      command: (action, context) => current().command(action, context ?? current().ctx),
      share: () => current().entries.find(entry => entry.type === 'custom')?.data,
    });
  } finally {
    await current()?.hooks.get('session_shutdown')?.({}, current().ctx);
    if (previous.url === undefined) delete process.env.PI_SHARE_URL; else process.env.PI_SHARE_URL = previous.url;
    if (previous.key === undefined) delete process.env.PI_SHARE_KEY; else process.env.PI_SHARE_KEY = previous.key;
    await service.close(); rmSync(dir, { recursive: true, force: true });
  }
}

for (const prefix of ['', '/pi-history']) test(`extension lifecycle at ${prefix || '/'}; resumed session stays offline`, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-ext-'));
  const key = 'extension-test-team-key-at-least-24-characters';
  const service = createService({ dataDir: dir, uploadKey: key, publicUrl: `http://localhost:9080${prefix}` });
  await new Promise(resolve => service.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${service.server.address().port}${prefix}`;
  const previous = { url: process.env.PI_SHARE_URL, key: process.env.PI_SHARE_KEY };
  process.env.PI_SHARE_URL = base + '/'; process.env.PI_SHARE_KEY = key;
  const entries = [{ type: 'message', message: { role: 'user', timestamp: 100, content: 'Historical prompt' } }];
  const hooks = new Map(), notifications = [];
  let command;
  const pi = {
    on: (name, handler) => hooks.set(name, handler),
    registerCommand: (_name, options) => { command = options.handler; },
    appendEntry: (customType, data) => entries.push({ type: 'custom', customType, data }),
  };
  const ctx = { cwd: '/tmp/project', sessionManager: { getBranch: () => entries }, ui: { setStatus() {}, confirm: async () => true, notify: (text, level) => notifications.push({ text, level }) } };
  try {
    await extension(pi);
    await hooks.get('session_start')({}, ctx);
    await command('start', ctx);
    assert.equal(notifications.at(-1).level, 'info');
    const share = entries.find(entry => entry.type === 'custom').data;
    assert.equal(share.server, base);
    assert.equal(new URL(share.url).pathname, `${prefix}/s/${share.id}`);
    await hooks.get('message_update')({ message: { role: 'assistant', timestamp: 200, content: [{ type: 'text', text: 'Streaming…' }] } }, ctx);
    // The final assistant text keeps the prose and drops the tool call that published separately.
    await hooks.get('message_end')({ message: { role: 'assistant', timestamp: 200, content: [{ type: 'text', text: 'Complete' }, { type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'pwd' } }] } }, ctx);
    await hooks.get('tool_execution_start')({ type: 'tool_execution_start', toolCallId: 'c1', toolName: 'bash', args: { command: 'pwd' } }, ctx);
    await hooks.get('tool_execution_end')({ type: 'tool_execution_end', toolCallId: 'c1', toolName: 'bash', args: { command: 'pwd' }, result: { content: [{ type: 'text', text: '/tmp/project' }] } }, ctx);
    await command('stop', ctx);
    let data = await fetch(base + `/api/shares/${share.id}`).then(r => r.json());
    assert.equal(data.live, false); assert.equal(data.records.length, 3);
    assert.equal(data.records[1].text, 'Complete');
    assert.equal(data.records[2].text, '{\n  "command": "pwd"\n}\n\n/tmp/project');
    assert.equal(JSON.stringify(data).includes(share.ownerKey), false);
    await hooks.get('session_shutdown')({}, ctx);
    await hooks.get('session_start')({}, ctx);
    await hooks.get('message_end')({ message: { role: 'user', timestamp: 300, content: 'Must remain private' } }, ctx);
    await hooks.get('session_shutdown')({}, ctx);
    data = await fetch(base + `/api/shares/${share.id}`).then(r => r.json());
    assert.equal(data.records.length, 3);
    await command('revoke', ctx);
    assert.equal((await fetch(base + `/api/shares/${share.id}`)).status, 404);
    await command('delete', ctx);
    assert.equal(entries.at(-1).data, null);
  } finally {
    await hooks.get('session_shutdown')?.({}, ctx);
    if (previous.url === undefined) delete process.env.PI_SHARE_URL; else process.env.PI_SHARE_URL = previous.url;
    if (previous.key === undefined) delete process.env.PI_SHARE_KEY; else process.env.PI_SHARE_KEY = previous.key;
    await service.close(); rmSync(dir, { recursive: true, force: true });
  }
});

test('a history upload publishes one tool record per assistant tool call (10a, 12a)', async () => {
  const branch = [
    { type: 'message', message: { role: 'user', timestamp: 100, content: 'List the directory' } },
    { type: 'message', message: { role: 'assistant', timestamp: 200, content: [
      { type: 'text', text: 'I will list it.' },
      { type: 'toolCall', id: 'h1', name: 'bash', arguments: { command: 'ls' } },
    ] } },
    { type: 'message', message: { role: 'toolResult', toolCallId: 'h1', toolName: 'bash', timestamp: 300, content: [{ type: 'text', text: 'a.txt' }] } },
  ];
  await withExtensionSession(branch, async ({ base, ctx, command, share }) => {
    await command('upload', ctx);
    const data = await fetch(`${base}/api/shares/${share().id}`).then(response => response.json());
    // Same order as live capture: the assistant message, then its tool, then the result.
    assert.deepEqual(data.records.map(record => record.kind), ['user', 'assistant', 'tool', 'toolResult']);
    assert.equal(data.records[1].text, 'I will list it.');
    assert.equal(data.records[2].id, 'tool:h1');
    assert.equal(data.records[2].text, '{\n  "command": "ls"\n}\n\na.txt');
  });
});

test('tool arguments survive a tool_execution_end event without args (12a)', async () => {
  await withExtensionSession([], async ({ base, ctx, hooks, command, share }) => {
    await command('start', ctx);
    await hooks.get('tool_execution_start')({ type: 'tool_execution_start', toolCallId: 'e1', toolName: 'bash', args: { command: 'ls' } }, ctx);
    // Pi 1.5 `ToolExecutionEndEvent` has no `args` field.
    await hooks.get('tool_execution_end')({ type: 'tool_execution_end', toolCallId: 'e1', toolName: 'bash', result: { content: [{ type: 'text', text: 'a.txt' }] } }, ctx);
    await command('stop', ctx);
    const data = await fetch(`${base}/api/shares/${share().id}`).then(response => response.json());
    assert.equal(data.records.length, 1);
    assert.equal(data.records[0].id, 'tool:e1');
    assert.equal(data.records[0].status, 'done');
    assert.equal(data.records[0].text, '{\n  "command": "ls"\n}\n\na.txt');
  });
});

test('a history tool call with no result publishes as running with its arguments (6, 12a)', async () => {
  const branch = [
    { type: 'message', message: { role: 'assistant', timestamp: 200, content: [
      { type: 'text', text: 'Working.' },
      { type: 'toolCall', id: 'h2', name: 'bash', arguments: { command: 'pwd' } },
    ] } },
  ];
  await withExtensionSession(branch, async ({ base, ctx, command, share }) => {
    await command('upload', ctx);
    const data = await fetch(`${base}/api/shares/${share().id}`).then(response => response.json());
    const tool = data.records.find(record => record.kind === 'tool');
    assert.equal(tool.id, 'tool:h2');
    assert.equal(tool.status, 'running');
    assert.equal(tool.error, false);
    assert.equal(tool.text, '{\n  "command": "pwd"\n}');
  });
});

test('a failed history tool result publishes an error step with the arguments (6, 12a)', async () => {
  const branch = [
    { type: 'message', message: { role: 'assistant', timestamp: 200, content: [
      { type: 'toolCall', id: 'h3', name: 'bash', arguments: { command: 'rm -rf build' } },
    ] } },
    { type: 'message', message: { role: 'toolResult', toolCallId: 'h3', toolName: 'bash', isError: true, timestamp: 300, content: [{ type: 'text', text: 'permission denied' }] } },
  ];
  await withExtensionSession(branch, async ({ base, ctx, command, share }) => {
    await command('upload', ctx);
    const data = await fetch(`${base}/api/shares/${share().id}`).then(response => response.json());
    const tool = data.records.find(record => record.kind === 'tool');
    assert.equal(tool.status, 'error');
    assert.equal(tool.error, true);
    assert.equal(tool.text, '{\n  "command": "rm -rf build"\n}\n\npermission denied');
  });
});

test('a branch-captured in-flight call keeps its arguments when the end event has none (12a)', async () => {
  const branch = [
    { type: 'message', message: { role: 'assistant', timestamp: 200, content: [
      { type: 'toolCall', id: 'h4', name: 'bash', arguments: { command: 'ls' } },
    ] } },
  ];
  await withExtensionSession(branch, async ({ base, ctx, hooks, command, share }) => {
    // `start` captures the branch first, so only the capture can supply the arguments to the end event.
    await command('start', ctx);
    await hooks.get('tool_execution_end')({ type: 'tool_execution_end', toolCallId: 'h4', toolName: 'bash', result: { content: [{ type: 'text', text: 'a.txt' }] } }, ctx);
    await command('stop', ctx);
    const data = await fetch(`${base}/api/shares/${share().id}`).then(response => response.json());
    const tool = data.records.find(record => record.id === 'tool:h4');
    assert.equal(tool.status, 'done');
    assert.equal(tool.text, '{\n  "command": "ls"\n}\n\na.txt');
  });
});

test('assistant text keeps prose and omission placeholders, drops tool calls, and publishes thinking separately (10a, 10b, 11)', () => {
  const record = messageRecord({ role: 'assistant', timestamp: 210, content: [
    { type: 'text', text: 'I will open the file.' },
    { type: 'toolCall', id: 'c1', name: 'read', arguments: { path: '/tmp/listed-path' } },
    { type: 'thinking', thinking: 'private reasoning', thinkingSignature: 'secret-signature' },
    { type: 'image', data: 'image-bytes' },
    { type: 'widget', payload: 'unknown-payload' },
  ] });
  assert.equal(record.text, 'I will open the file.\n\n[image omitted]\n\n[widget block omitted]');
  assert.equal(record.thinking, 'private reasoning');
  assert.equal(JSON.stringify(record).includes('/tmp/listed-path'), false);
  assert.equal(JSON.stringify(record).includes('secret-signature'), false);
  assert.equal(record.text.includes('Tool:'), false);
  assert.equal(record.text.includes('toolCall'), false);
  assert.equal(record.text.includes('private reasoning'), false);
  assert.equal(record.text.includes('image-bytes'), false);
});

test('thinking stays capped at 24000 characters with the truncation suffix (3, 11)', () => {
  const record = messageRecord({ role: 'assistant', timestamp: 215, content: [
    { type: 'text', text: 'reply' },
    { type: 'thinking', thinking: 'a'.repeat(30000) },
  ] });
  assert.equal(record.text, 'reply');
  assert.ok(record.thinking.endsWith(suffix));
  assert.equal(record.thinking.length, 24000 + suffix.length);
});

test('an assistant message that only calls a tool publishes empty text and does not throw (10a)', () => {
  const record = messageRecord({ role: 'assistant', timestamp: 220, content: [{ type: 'toolCall', id: 'c2', name: 'bash', arguments: { command: 'cat /tmp/listed-path' } }] });
  assert.equal(record.text, '');
  assert.equal(JSON.stringify(record).includes('/tmp/listed-path'), false);
  assert.equal(JSON.stringify(record).includes('bash'), false);
});

test('a finished tool record keeps both the arguments and the result (12a)', () => {
  const record = toolRecord({ type: 'tool_execution_end', toolCallId: 'c3', toolName: 'bash', args: { command: 'ls' }, result: { content: [{ type: 'text', text: 'a.txt' }] } });
  assert.equal(record.status, 'done');
  assert.equal(record.text, '{\n  "command": "ls"\n}\n\na.txt');
});

test('a tool record publishes its arguments when it has no result yet, and omits empty parts (12a)', () => {
  const running = toolRecord({ type: 'tool_execution_start', toolCallId: 'c4', toolName: 'grep', args: { pattern: 'needle' } });
  assert.equal(running.status, 'running');
  assert.equal(running.text, '{\n  "pattern": "needle"\n}');
  assert.equal(toolRecord({ type: 'tool_execution_end', toolCallId: 'c5', toolName: 'bash', args: { command: 'ls' }, result: { content: [] } }).text, '{\n  "command": "ls"\n}');
});

test('tool record text stays capped at 24000 characters with the truncation suffix (12a, 3)', () => {
  const record = toolRecord({ type: 'tool_execution_end', toolCallId: 'c6', toolName: 'bash', args: { command: 'a'.repeat(30000) }, result: { content: [{ type: 'text', text: 'b'.repeat(30000) }] } });
  assert.ok(record.text.startsWith('{\n  "command": "a'));
  assert.ok(record.text.endsWith(suffix));
  assert.equal(record.text.length, 24000 + suffix.length);
});

test('Pi versions with a built-in /share are detected from the version string', () => {
  assert.equal(piHasBuiltInShare('1.4.0'), false);
  assert.equal(piHasBuiltInShare('1.4.9'), false);
  assert.equal(piHasBuiltInShare('1.5.0'), true);
  assert.equal(piHasBuiltInShare('1.5.2'), true);
  assert.equal(piHasBuiltInShare('1.5.2-beta.1'), true);
  assert.equal(piHasBuiltInShare('1.10.0'), true);
  assert.equal(piHasBuiltInShare('2.0.0'), true);
  assert.equal(piHasBuiltInShare(undefined), false);
  assert.equal(piHasBuiltInShare('unknown'), false);
});

test('continue accepts one share id or the viewer URL under the service URL (24, 24a)', () => {
  const id = 'A'.repeat(32);
  const base = 'https://logs.example.com/pi-history';
  assert.equal(shareIdFromArgument(id, base), id);
  assert.equal(shareIdFromArgument(`${base}/s/${id}`, base), id);
  assert.equal(shareIdFromArgument(`${base}/s/${id}/`, base), id);
  assert.equal(shareIdFromArgument(`${base}/s/${id}#record-7`, base), id);
  // Rejected: another origin, another path, credentials, a query string, a bad id.
  for (const argument of [
    `https://other.example.com/pi-history/s/${id}`,
    `https://logs.example.com/s/${id}`,
    `https://logs.example.com/pi-history/other/s/${id}`,
    `https://logs.example.com/pi-history/s/${id}?ref=1`,
    `https://user:secret@logs.example.com/pi-history/s/${id}`,
    `${base}/s/${id}/extra`,
    `${base}/s/short`,
    id.slice(0, 31),
    'not a share',
    '',
  ]) assert.throws(() => shareIdFromArgument(argument, base), /Usage: continue \[--from share\|url\|file\|jira\]/, argument);
});

test('continue imports a share as a local session with the marker, roles, order, and text only (24, 26, 29-34, 35)', async () => {
  const sourceRecords = [
    { id: 'r1', kind: 'user', timestamp: 1, text: 'First prompt' },
    {
      id: 'r2', kind: 'assistant', timestamp: 2, text: 'First answer', model: 'secret-model',
      thinking: 'private reasoning', errorMessage: 'secret error', signature: 'secret-signature',
      image: 'image-bytes', path: '/home/publisher/notes.md',
    },
    { id: 'r3', kind: 'tool', timestamp: 3, text: '{"command":"ls"}\n\na.txt', errorMessage: 'secret error', signature: 'secret-signature' },
    { id: 'r4', kind: 'notice', timestamp: 4, text: 'Publisher navigated to another branch.' },
    { id: 'r5', kind: 'user', timestamp: 5, text: '   ' },
    { id: 'r6', kind: 'assistant', timestamp: 6, text: 'Second answer' },
  ];
  await withExtensionSession([], async ({ base, key, sessions, current, command }) => {
    const source = await publishShare(base, key, sourceRecords);
    const shareUrl = `${base}/s/${source.id}`;
    const before = await fetch(`${base}/api/shares/${source.id}`).then(response => response.json());

    // The URL argument form, one argument. A trailing slash and a fragment are
    // ignored, and the marker still holds the canonical URL (rules 24, 30b).
    await command(`continue ${shareUrl}/#record-7`);

    assert.equal(sessions.length, 2, 'the import replaces the session once');
    const branch = current().entries;
    // Rule 30: the marker is the first branch entry and names the source share.
    assert.equal(branch[0].type, 'custom');
    assert.equal(branch[0].customType, IMPORT);
    assert.equal(branch[0].data.shareUrl, shareUrl);
    assert.match(branch[0].data.importedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.equal(new Date(branch[0].data.importedAt).toISOString(), branch[0].data.importedAt);

    // Rules 31 and 32: record order, roles kept, other kinds text-only, empty text skipped.
    const imported = branch.slice(1);
    assert.deepEqual(imported.map(entry => entry.type), ['message', 'message', 'custom_message', 'custom_message', 'message']);
    assert.deepEqual(imported.map(entry => entry.type === 'message' ? entry.message.role : 'custom'), ['user', 'assistant', 'custom', 'custom', 'assistant']);
    assert.deepEqual(imported.map(entry => entry.type === 'message' ? entry.message.content[0].text : entry.content), [
      'First prompt', 'First answer', '{"command":"ls"}\n\na.txt', 'Publisher navigated to another branch.', 'Second answer',
    ]);
    for (const entry of imported) {
      if (entry.type === 'custom_message') {
        // Rule 32a: every custom message carries the canonical share URL.
        assert.equal(entry.customType, shareUrl);
        assert.equal(typeof entry.content, 'string');
        continue;
      }
      assert.deepEqual(entry.message.content.map(block => block.type), ['text']);
    }
    // Rule 32: no tool call message and no tool result message.
    assert.equal(branch.some(entry => entry.message?.role === 'toolResult'), false);
    assert.equal(branch.some(entry => entry.type === 'message' && entry.message.content.some(block => block.type === 'toolCall')), false);
    // Rule 33: no thinking, error, signature, image, credential, or local path travels.
    const stored = JSON.stringify(branch);
    for (const secret of ['private reasoning', 'secret error', 'secret-signature', 'image-bytes', '/home/publisher/notes.md', 'secret-model', source.ownerKey]) {
      assert.equal(stored.includes(secret), false, secret);
    }
    // Rules 25a and 33b: no idle wait and no agent turn.
    assert.equal(sessions[0].waited, false);
    assert.deepEqual(current().sent, []);
    assert.deepEqual(sessions[0].sent, []);
    // Rule 29: the replaced session keeps its branch.
    assert.deepEqual(sessions[0].entries, []);
    // Rules 34 and 34a: no publish, no share creation, no owner entry.
    assert.equal(branch.some(entry => entry.customType === OWNER), false);
    const directory = await fetch(base + '/api/shares').then(response => response.json());
    assert.equal(directory.length, 1);
    // Rule 35: the source share keeps its records and update time.
    const after = await fetch(`${base}/api/shares/${source.id}`).then(response => response.json());
    assert.equal(after.updated, before.updated);
    assert.deepEqual(after.records, before.records);
  });
});

test('continue rejects a missing or revoked share without replacing the session (27, 27a)', async () => {
  await withExtensionSession([], async ({ base, key, sessions, current, command }) => {
    await command(`continue ${'m'.repeat(32)}`);
    assert.equal(current().notifications.at(-1).level, 'error');
    assert.match(current().notifications.at(-1).text, /missing or revoked/);

    const revoked = await publishShare(base, key, [{ id: 'r1', kind: 'user', timestamp: 1, text: 'prompt' }]);
    await fetch(`${base}/api/shares/${revoked.id}/revoke`, { method: 'POST', headers: { Authorization: `Bearer ${revoked.ownerKey}` } });
    await command(`continue ${revoked.id}`);
    assert.match(current().notifications.at(-1).text, /missing or revoked/);

    assert.equal(current().notifications.filter(entry => entry.level === 'error').length, 2);
    assert.equal(sessions.length, 1);
  });
});

test('continue rejects a share with no non-empty text and one over the record limit (27b, 28)', async () => {
  await withExtensionSession([], async ({ base, key, sessions, current, command }) => {
    const empty = await publishShare(base, key, [
      { id: 'e1', kind: 'user', timestamp: 1, text: '   ' },
      { id: 'e2', kind: 'assistant', timestamp: 2, text: '' },
    ]);
    await command(`continue ${empty.id}`);
    assert.match(current().notifications.at(-1).text, /no text to import/);

    const many = Array.from({ length: 2001 }, (_, index) => ({ id: `n${index}`, kind: 'user', timestamp: index, text: `prompt ${index}` }));
    const large = await publishShare(base, key, many);
    await command(`continue ${large.id}`);
    const limit = current().notifications.at(-1);
    assert.equal(limit.level, 'error');
    assert.match(limit.text, /2001 records/);
    assert.match(limit.text, /2000/);

    assert.equal(sessions.length, 1);
  });
});

test('continue rejects a bad argument, a foreign origin, a missing service URL, and a self-import (24a, 24b, 24c)', async () => {
  await withExtensionSession([], async ({ base, key, sessions, current, command }) => {
    const source = await publishShare(base, key, [{ id: 'r1', kind: 'user', timestamp: 1, text: 'prompt' }]);
    for (const action of [
      'continue',
      `continue ${source.id} now`,
      `continue https://elsewhere.example.com/s/${source.id}`,
      `continue ${base}/s/${source.id}?ref=1`,
      `continue ${base}/other/${source.id}`,
    ]) {
      await command(action);
      assert.equal(current().notifications.at(-1).level, 'error', action);
      assert.match(current().notifications.at(-1).text, /Usage: continue \[--from share\|url\|file\|jira\]/, action);
    }
    assert.equal(sessions.length, 1);

    // Rule 24c: the service URL must be set before an import.
    const url = process.env.PI_SHARE_URL;
    delete process.env.PI_SHARE_URL;
    try {
      await command(`continue ${source.id}`);
      assert.match(current().notifications.at(-1).text, /Set PI_SHARE_URL/);
    } finally { process.env.PI_SHARE_URL = url; }
    assert.equal(sessions.length, 1);

    // Rule 24b: the share this session already publishes is not a source.
    await command('start');
    const own = current().entries.find(entry => entry.customType === OWNER).data;
    await command(`continue ${own.id}`);
    assert.match(current().notifications.at(-1).text, /already publishes that share/);
    assert.equal(sessions.length, 1);
  });
});

test('continue reports a Pi context that cannot start a new session and changes nothing (29a)', async () => {
  await withExtensionSession([], async ({ base, key, sessions, current, command }) => {
    await command('start');
    const live = current().entries.find(entry => entry.customType === OWNER).data;
    const target = await publishShare(base, key, [{ id: 'r1', kind: 'user', timestamp: 1, text: 'target prompt' }]);
    delete current().ctx.newSession;
    await command(`continue ${target.id}`);

    assert.match(current().notifications.at(-1).text, /cannot start a new session/);
    assert.equal(sessions.length, 1);
    // The current share is untouched because the capability check comes first.
    const saved = await fetch(`${base}/api/shares/${live.id}`).then(response => response.json());
    assert.equal(saved.live, true);
  });
});

test('continue ignores the draft of the source share (33a)', async () => {
  await withExtensionSession([], async ({ base, key, current, command }) => {
    const source = await publishShare(base, key, [{ id: 'r1', kind: 'user', timestamp: 1, text: 'sent prompt' }], {
      live: true, draft: { revision: 1, text: 'unsent draft text' },
    });
    await command(`continue ${source.id}`);

    const stored = JSON.stringify(current().entries);
    assert.equal(stored.includes('sent prompt'), true);
    assert.equal(stored.includes('unsent draft text'), false);
  });
});

test('continue does nothing when the publisher declines the confirmation (25)', async () => {
  await withExtensionSession([], async ({ base, key, sessions, current, command }) => {
    const source = await publishShare(base, key, [{ id: 'r1', kind: 'user', timestamp: 1, text: 'prompt' }]);
    await command(`continue ${source.id}`);
    assert.equal(sessions.length, 1);
    assert.deepEqual(current().entries, []);
    assert.deepEqual(current().notifications.filter(entry => entry.level === 'error'), []);
  }, { confirm: () => false });
});

test('continue waits for a busy agent and reports one that never settles after 60 seconds (25a)', async (t) => {
  await withExtensionSession([], async ({ base, key, sessions, current, command }) => {
    const source = await publishShare(base, key, [{ id: 'r1', kind: 'user', timestamp: 1, text: 'prompt' }]);
    sessions[0].idle = false;
    await command(`continue ${source.id}`);
    assert.equal(sessions[0].waited, true);
    assert.equal(sessions.length, 2);
  });

  t.mock.timers.enable({ apis: ['setTimeout'] });
  await withExtensionSession([], async ({ base, key, sessions, current, command }) => {
    const source = await publishShare(base, key, [{ id: 'r1', kind: 'user', timestamp: 1, text: 'prompt' }]);
    sessions[0].idle = false;
    const pending = command(`continue ${source.id}`);
    let spins = 0;
    while (!sessions[0].waited && spins++ < 5000) await new Promise(resolve => setImmediate(resolve));
    assert.equal(sessions[0].waited, true, 'the import reaches the idle wait');
    t.mock.timers.tick(60000);
    await pending;
    assert.match(current().notifications.at(-1).text, /still busy after 60 seconds/);
    assert.equal(sessions.length, 1);
  }, { waitForIdle: () => new Promise(() => {}) });
});

test('continue flushes and stops the current share before it replaces the session (25b)', async () => {
  let base, live, replaced;
  await withExtensionSession([], async ({ base: url, key, sessions, current, command, hooks, ctx }) => {
    base = url;
    const target = await publishShare(base, key, [{ id: 'r1', kind: 'user', timestamp: 1, text: 'target prompt' }]);
    await command('start');
    live = current().entries.find(entry => entry.customType === OWNER).data;
    await hooks.get('message_end')({ message: { role: 'user', timestamp: 300, content: 'Queued before the import' } }, ctx);
    await command(`continue ${target.id}`);

    assert.equal(sessions.length, 2);
    const saved = await fetch(`${base}/api/shares/${live.id}`).then(response => response.json());
    assert.equal(saved.live, false);
    assert.ok(saved.records.some(record => record.text === 'Queued before the import'));
  }, {
    beforeReplace: async () => { replaced = await fetch(`${base}/api/shares/${live.id}`).then(response => response.json()); },
  });
  // The share is already flushed and stopped when Pi replaces the session.
  assert.equal(replaced.live, false);
  assert.ok(replaced.records.some(record => record.text === 'Queued before the import'));
});

test('continue warns that only acknowledged uploads are stored when the final flush fails (25b)', async () => {
  let firstWarningBeforeReplace;
  await withExtensionSession([], async ({ base, key, sessions, current, command }) => {
    const target = await publishShare(base, key, [{ id: 'r1', kind: 'user', timestamp: 1, text: 'target prompt' }]);
    await command('start');
    const live = current().entries.find(entry => entry.customType === OWNER).data;
    await fetch(`${base}/api/shares/${live.id}/revoke`, { method: 'POST', headers: { Authorization: `Bearer ${live.ownerKey}` } });
    await command(`continue ${target.id}`);

    assert.equal(sessions.length, 2);
    const warnings = sessions[0].notifications.filter(entry => entry.level === 'warning');
    // The rule-25b warning comes first. `stop()` warns about a failed stop with
    // its own wording, so the attribution, not the phrase, proves both paths.
    assert.equal(warnings[0]?.text.startsWith('The final sync failed'), true, JSON.stringify(warnings));
    assert.ok(warnings.some(entry => entry.text.startsWith('Could not stop the current share')), JSON.stringify(warnings));
  }, {
    beforeReplace: session => {
      firstWarningBeforeReplace = session.notifications.find(entry => entry.level === 'warning')?.text;
    },
  });
  assert.equal(firstWarningBeforeReplace?.startsWith('The final sync failed'), true, firstWarningBeforeReplace);
});

test('continue still tells the service to stop when the final flush fails (4, 19, 25b)', async () => {
  let base, live, replaced;
  // One message fills the share, so the record queued below cannot be stored.
  await withExtensionSession([{ type: 'message', message: { role: 'user', timestamp: 100, content: 'First prompt' } }], async ({ base: url, key, sessions, current, command, hooks, ctx }) => {
    base = url;
    const target = await publishShare(base, key, [{ id: 'r1', kind: 'user', timestamp: 1, text: 'target prompt' }]);
    await command('start');
    live = current().entries.find(entry => entry.customType === OWNER).data;
    // The share holds its one allowed record, so the next upload fails and the
    // final flush fails before `/stop`.
    await hooks.get('message_end')({ message: { role: 'user', timestamp: 300, content: 'Over the record limit' } }, ctx);
    await command(`continue ${target.id}`);

    assert.equal(sessions.length, 2);
    const warnings = sessions[0].notifications.filter(entry => entry.level === 'warning');
    assert.equal(warnings[0]?.text.startsWith('The final sync failed'), true, JSON.stringify(warnings));
  }, {
    service: { maxRecords: 1 },
    beforeReplace: async () => { replaced = await fetch(`${base}/api/shares/${live.id}`).then(response => response.json()); },
  });
  // The stop request still landed, so the share is not live after the import.
  assert.equal(replaced.live, false);
  assert.equal(replaced.records.length, 1);
});

test('a later publish in an imported session creates a new share and uploads no marker or errorMessage (30a, 30c, 34b)', async () => {
  await withExtensionSession([], async ({ base, key, current, command }) => {
    const source = await publishShare(base, key, [
      { id: 'r1', kind: 'user', timestamp: 1, text: 'First prompt' },
      { id: 'r2', kind: 'assistant', timestamp: 2, text: 'First answer', errorMessage: 'secret error', thinking: 'private reasoning' },
      { id: 'r3', kind: 'toolResult', timestamp: 3, text: 'command output', errorMessage: 'secret error' },
    ]);
    await command(`continue ${source.id}`);

    // Rule 30a: status names the source share before any publish.
    await command('status');
    assert.ok(current().notifications.at(-1).text.includes(`Source share: ${base}/s/${source.id}`));
    assert.match(current().notifications.at(-1).text, /Not shared/);

    await command('upload');
    const owner = current().entries.find(entry => entry.customType === OWNER).data;
    assert.notEqual(owner.id, source.id);
    assert.notEqual(owner.ownerKey, source.ownerKey);
    const published = await fetch(`${base}/api/shares/${owner.id}`).then(response => response.json());
    const stored = JSON.stringify(published.records);
    assert.equal(stored.includes('pi-share-history-import-v1'), false);
    assert.equal(stored.includes('secret error'), false);
    assert.equal(stored.includes('private reasoning'), false);
    assert.equal(published.records.some(record => 'errorMessage' in record), false);
    // Rule 31: the imported messages keep their role and order in the new share.
    assert.deepEqual(published.records.map(record => record.kind), ['user', 'assistant']);

    // Rule 30a: status names both the source share and the current viewer URL.
    await command('status');
    assert.ok(current().notifications.at(-1).text.includes(`Source share: ${base}/s/${source.id}`));
    assert.ok(current().notifications.at(-1).text.includes(owner.url));
  });
});

test('a later publish keeps every same-role imported message in order (31)', async () => {
  await withExtensionSession([], async ({ base, key, current, command }) => {
    const source = await publishShare(base, key, [
      { id: 'r1', kind: 'user', timestamp: 1000, text: 'p1' },
      { id: 'r2', kind: 'assistant', timestamp: 1001, text: 'a1' },
      { id: 'r3', kind: 'user', timestamp: 1002, text: 'p2' },
      { id: 'r4', kind: 'assistant', timestamp: 1003, text: 'a2' },
    ]);
    await command(`continue ${source.id}`);
    // Distinct message timestamps keep the Pi message ids distinct, so the
    // publish keeps all four records instead of collapsing same-role pairs.
    const stamps = current().entries.filter(entry => entry.type === 'message').map(entry => entry.message.timestamp);
    assert.equal(new Set(stamps).size, stamps.length, `duplicate message timestamps: ${stamps}`);

    await command('upload');
    const owner = current().entries.find(entry => entry.customType === OWNER).data;
    const published = await fetch(`${base}/api/shares/${owner.id}`).then(response => response.json());
    assert.deepEqual(published.records.map(record => record.kind), ['user', 'assistant', 'user', 'assistant']);
    assert.deepEqual(published.records.map(record => record.text), ['p1', 'a1', 'p2', 'a2']);
  });
});

test('stop tells the service the share is not live even when the final flush fails (4, 19)', async () => {
  // One message fills the share, so the record queued below cannot be stored.
  await withExtensionSession([{ type: 'message', message: { role: 'user', timestamp: 100, content: 'First prompt' } }], async ({ base, current, command, hooks, ctx }) => {
    await command('start');
    const live = current().entries.find(entry => entry.customType === OWNER).data;
    await hooks.get('message_end')({ message: { role: 'user', timestamp: 300, content: 'Over the record limit' } }, ctx);
    await command('stop');

    assert.equal(current().notifications.at(-1).level, 'error');
    // The failed flush did not skip the stop request.
    const saved = await fetch(`${base}/api/shares/${live.id}`).then(response => response.json());
    assert.equal(saved.live, false);
    assert.equal(saved.records.length, 1);
  }, { service: { maxRecords: 1 } });
});

test('continue reports a network or service read failure and creates no session (27a)', async () => {
  await withExtensionSession([], async ({ base, key, sessions, current, command }) => {
    const source = await publishShare(base, key, [{ id: 'r1', kind: 'user', timestamp: 1, text: 'prompt' }]);
    const url = process.env.PI_SHARE_URL;

    // A closed loopback port, so the read fails before any HTTP response.
    const closed = createServer(() => {});
    await new Promise(resolve => closed.listen(0, '127.0.0.1', resolve));
    const closedPort = closed.address().port;
    await new Promise(resolve => closed.close(resolve));
    process.env.PI_SHARE_URL = `http://127.0.0.1:${closedPort}`;
    try {
      await command(`continue ${'a'.repeat(32)}`);
      const failure = current().notifications.at(-1);
      assert.equal(failure.level, 'error');
      assert.match(failure.text, /Could not reach the sharing service/);
    } finally { process.env.PI_SHARE_URL = url; }
    assert.equal(sessions.length, 1);

    // A reachable service that answers with an error other than a missing share.
    const broken = createServer((_request, response) => {
      response.writeHead(503, { 'Content-Type': 'application/json' });
      response.end('{"error":"maintenance"}');
    });
    await new Promise(resolve => broken.listen(0, '127.0.0.1', resolve));
    process.env.PI_SHARE_URL = `http://127.0.0.1:${broken.address().port}`;
    try {
      await command(`continue ${source.id}`);
      const failure = current().notifications.at(-1);
      assert.equal(failure.level, 'error');
      assert.match(failure.text, /returned 503/);
    } finally {
      process.env.PI_SHARE_URL = url;
      await new Promise(resolve => broken.close(resolve));
    }
    assert.equal(sessions.length, 1);
    assert.deepEqual(current().entries, []);
  });
});

test('the continue grammar takes an explicit source kind before any request (37, 37a-37d, 37j)', () => {
  // Rule 37b: the bare form keeps the share kind and the whole argument.
  assert.deepEqual(continueSource('abc'), { kind: 'share', locator: 'abc' });
  assert.deepEqual(continueSource('  https://example.test/s/abc  '), { kind: 'share', locator: 'https://example.test/s/abc' });
  // Rule 37: the explicit form names the kind.
  assert.deepEqual(continueSource('--from share abc'), { kind: 'share', locator: 'abc' });
  assert.deepEqual(continueSource('--from url https://example.test/a.json'), { kind: 'url', locator: 'https://example.test/a.json' });
  // Rule 37a: any other token count is a usage error.
  for (const argument of ['', '   ', '--from', '--from url', '--from url a b', 'a b']) {
    assert.throws(() => continueSource(argument), /Usage: continue \[--from share\|url\|file\|jira\]/, argument);
  }
  // Rule 37c: an unknown kind is a usage error that names the kind.
  assert.throws(() => continueSource('--from ftp https://example.test/a.json'), /Unknown source kind "ftp"/);
});

test('continue --from share <id> imports the same session as the bare form (37d)', async () => {
  await withExtensionSession([], async ({ base, key, command, current, sessions }) => {
    const source = await publishShare(base, key, [{ id: 'r1', kind: 'user', timestamp: 1, text: 'Prompt' }]);
    await command(`continue --from share ${source.id}`);
    assert.equal(sessions.length, 2);
    assert.equal(current().entries[0].data.shareUrl, `${base}/s/${source.id}`);
    assert.equal(current().entries[0].data.sourceUrl, undefined);
  });
});

test('continue --from url imports a snapshot with the source marker, roles, order, and text only (30d, 30e, 32b, 37e-37l)', async () => {
  const records = [
    { id: 'r1', kind: 'user', timestamp: 1, text: 'First prompt' },
    { id: 'r2', kind: 'assistant', timestamp: 2, text: 'First answer' },
    { id: 'r3', kind: 'tool', timestamp: 3, text: '{"command":"ls"}' },
    { id: 'r4', kind: 'user', timestamp: 4, text: '   ' },
    { id: 'r5', kind: 'assistant', timestamp: 5, text: 'Second answer' },
  ];
  const endpoint = await serveSnapshot((req, res, reply) => reply.json(snapshotFor(endpoint.locator, records)));
  try {
    await withExtensionSession([], async ({ command, current, sessions }) => {
      await command(`continue --from url ${endpoint.locator}`);
      assert.equal(sessions.length, 2, 'the import replaces the session once');
      const branch = current().entries;
      // Rules 30d and 30e: the marker is first, names the kind and the source URL, and holds no shareUrl.
      assert.equal(branch[0].type, 'custom');
      assert.equal(branch[0].customType, IMPORT);
      assert.equal(branch[0].data.sourceKind, 'https');
      assert.equal(branch[0].data.sourceUrl, endpoint.locator);
      assert.equal(branch[0].data.shareUrl, undefined);
      assert.match(branch[0].data.importedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      assert.equal(new Date(branch[0].data.importedAt).toISOString(), branch[0].data.importedAt);
      // Rules 37k and 37l: roles kept in order, other kinds text-only, empty text skipped.
      const imported = branch.slice(1);
      assert.deepEqual(imported.map(entry => entry.type), ['message', 'message', 'custom_message', 'message']);
      assert.deepEqual(imported.map(entry => entry.type === 'message' ? entry.message.content[0].text : entry.content), [
        'First prompt', 'First answer', '{"command":"ls"}', 'Second answer',
      ]);
      // Rule 32b: every custom message carries the source URL.
      assert.equal(imported[2].customType, endpoint.locator);
      // Rule 38a: the request holds no credential and the snapshot media type.
      assert.equal(endpoint.seen.length, 1);
      assert.equal(endpoint.seen[0].headers.accept, SNAPSHOT_TYPE);
      assert.equal(endpoint.seen[0].headers.authorization, undefined);
      // Rules 33b and 34: no agent turn, no publish, no owner entry.
      assert.deepEqual(current().sent, []);
      assert.equal(branch.some(entry => entry.customType === OWNER), false);
      // Rules 25a and 30f: no idle wait, and status names the source URL.
      assert.equal(sessions[0].waited, false);
      await command('status');
      assert.ok(current().notifications.at(-1).text.includes('Source: ' + endpoint.locator));
      assert.equal(current().notifications.at(-1).text.includes('Source share:'), false);
    });
  } finally { await endpoint.close(); }
});

test('continue --from url reports each snapshot failure and creates no session (37f, 37g, 38, 38c)', async () => {
  const records = [{ id: 'r1', kind: 'user', timestamp: 1, text: 'Prompt' }];
  const endpoint = await serveSnapshot((req, res, reply) => {
    const step = endpoint.seen.length;
    if (step === 1) return reply.json({ error: 'no' }, 'application/json', 404);
    if (step === 2) return reply.json(snapshotFor(endpoint.locator, records), 'application/json');
    if (step === 3) return reply.json(snapshotFor(endpoint.locator, records, { version: 7 }));
    if (step === 4) { res.writeHead(302, { Location: 'https://elsewhere.test/a.json' }); res.end(); return; }
    if (step === 5) return reply.json(snapshotFor(endpoint.locator, records, { source: { kind: 'jira', locator: endpoint.locator, retrievedAt: '2026-12-03T10:00:00.000Z' } }));
    if (step === 6) return reply.json(snapshotFor('https://elsewhere.test/a.json', records));
    if (step === 7) return reply.json(snapshotFor(endpoint.locator, records, { records: [{ id: 'r1', kind: 'user', timestamp: 1, text: 'x', signature: 's' }] }));
    return reply.json(snapshotFor(endpoint.locator, records, { records: [] }));
  });
  try {
    await withExtensionSession([], async ({ command, current, sessions }) => {
      const cases = [
        /response status is 404/,
        /media type is application\/json/,
        /version is 7.*supports version 1/,
        /response status is 302/,
        /source kind is "jira"/,
        /source locator "https:\/\/elsewhere\.test\/a\.json" differs/,
        /field "signature"/,
        /holds no text to import/,
      ];
      for (const pattern of cases) {
        await command(`continue --from url ${endpoint.locator}`);
        assert.equal(current().notifications.at(-1).level, 'error', String(pattern));
        assert.match(current().notifications.at(-1).text, pattern);
        assert.equal(sessions.length, 1, 'no session for an error');
        assert.deepEqual(current().entries, []);
      }
    });
  } finally { await endpoint.close(); }
});

test('continue --from url rejects a bad locator with a usage error and sends no request (4g, 37f, 38a)', async () => {
  const endpoint = await serveSnapshot((req, res, reply) => reply.json(snapshotFor(endpoint.locator, [])));
  try {
    await withExtensionSession([], async ({ command, current, sessions }) => {
      const port = new URL(endpoint.locator).port;
      for (const locator of [
        `http://127.0.0.1:${port}/snapshot.json`,
        `${endpoint.locator}?token=secret`,
        `${endpoint.locator}#part`,
        `https://user:key@127.0.0.1:${port}/snapshot.json`,
        'not-a-url',
      ]) {
        await command(`continue --from url ${locator}`);
        assert.equal(current().notifications.at(-1).level, 'error', locator);
        assert.match(current().notifications.at(-1).text, /Usage: continue \[--from share\|url\|file\|jira\]/, locator);
        assert.equal(sessions.length, 1, locator);
      }
      // Rule 38a: a rejected locator sends no request and holds no credential.
      assert.equal(endpoint.seen.length, 0);
    });
  } finally { await endpoint.close(); }
});

test('continue rejects an unknown kind and a bad token count without a request (37a, 37c)', async () => {
  const endpoint = await serveSnapshot((req, res, reply) => reply.json(snapshotFor(endpoint.locator, [])));
  try {
    await withExtensionSession([], async ({ command, current, sessions }) => {
      for (const action of [`continue --from ftp ${endpoint.locator}`, 'continue --from url', `continue --from url ${endpoint.locator} extra`]) {
        await command(action);
        assert.equal(current().notifications.at(-1).level, 'error', action);
        assert.match(current().notifications.at(-1).text, /Usage: continue/, action);
        assert.equal(sessions.length, 1, action);
      }
      assert.equal(endpoint.seen.length, 0);
    });
  } finally { await endpoint.close(); }
});

test('continue --from url needs no PI_SHARE_URL and the share form still does (24c, 37f)', async () => {
  const endpoint = await serveSnapshot((req, res, reply) => reply.json(snapshotFor(endpoint.locator, [
    { id: 'r1', kind: 'user', timestamp: 1, text: 'Prompt from a snapshot' },
  ])));
  const previous = process.env.PI_SHARE_URL;
  try {
    await withExtensionSession([], async ({ command, current, sessions }) => {
      delete process.env.PI_SHARE_URL;
      // Rule 37f: the `url` kind does not require the service URL.
      await command(`continue --from url ${endpoint.locator}`);
      assert.equal(sessions.length, 2);
      assert.equal(current().entries[0].data.sourceUrl, endpoint.locator);
      assert.equal(current().entries[0].data.shareUrl, undefined);
      assert.equal(endpoint.seen.length, 1);
    });
  } finally {
    if (previous === undefined) delete process.env.PI_SHARE_URL; else process.env.PI_SHARE_URL = previous;
    await endpoint.close();
  }
});

test('a later publish in a snapshot-imported session uploads no marker and keeps the source URL (30c, 30f, 34b, 38e)', async () => {
  const endpoint = await serveSnapshot((req, res, reply) => reply.json(snapshotFor(endpoint.locator, [
    { id: 'r1', kind: 'user', timestamp: 1, text: 'First prompt' },
    { id: 'r2', kind: 'assistant', timestamp: 2, text: 'First answer' },
  ])));
  try {
    await withExtensionSession([], async ({ base, current, command }) => {
      await command(`continue --from url ${endpoint.locator}`);
      // Rule 30f: status names the source URL, and no share exists yet.
      await command('status');
      assert.ok(current().notifications.at(-1).text.includes(`Source: ${endpoint.locator}`));
      assert.match(current().notifications.at(-1).text, /Not shared/);

      // Rule 34b: a later upload creates a new share with its own owner key.
      await command('upload');
      const owner = current().entries.find(entry => entry.customType === OWNER).data;
      const published = await fetch(`${base}/api/shares/${owner.id}`).then(response => response.json());
      // Rule 30c and 38e: the uploaded records hold no import marker.
      assert.equal(JSON.stringify(published.records).includes(IMPORT), false);
      assert.deepEqual(published.records.map(record => record.kind), ['user', 'assistant']);

      // Rule 30f: status names both the source URL and the viewer URL.
      await command('status');
      assert.ok(current().notifications.at(-1).text.includes(`Source: ${endpoint.locator}`));
      assert.ok(current().notifications.at(-1).text.includes(owner.url));
    });
  } finally { await endpoint.close(); }
});

test('continue --from url reports a snapshot over the 2,000-record import limit (37h)', async () => {
  const records = Array.from({ length: 2001 }, (_, index) => ({ id: `r${index}`, kind: 'user', timestamp: index, text: `line ${index}` }));
  const endpoint = await serveSnapshot((req, res, reply) => reply.json(snapshotFor(endpoint.locator, records)));
  try {
    await withExtensionSession([], async ({ command, current, sessions }) => {
      await command(`continue --from url ${endpoint.locator}`);
      assert.equal(current().notifications.at(-1).level, 'error');
      assert.match(current().notifications.at(-1).text, /holds 2001 records/);
      assert.match(current().notifications.at(-1).text, /2000/);
      assert.equal(sessions.length, 1, 'no session over the record limit');
      assert.deepEqual(current().entries, []);
    });
  } finally { await endpoint.close(); }
});

test('continue --from file imports a snapshot with the source marker, roles, order, and text only (39, 39c, 39i-39k, 40, 40a, 40d, 40e)', async () => {
  await withFileRoot(async root => {
    const records = [
      { id: 'r1', kind: 'user', timestamp: 1, text: 'First prompt' },
      { id: 'r2', kind: 'assistant', timestamp: 2, text: 'First answer' },
      { id: 'r3', kind: 'tool', timestamp: 3, text: '{"command":"ls"}' },
      { id: 'r4', kind: 'user', timestamp: 4, text: '   ' },
      { id: 'r5', kind: 'assistant', timestamp: 5, text: 'Second answer' },
    ];
    const name = 'saved.snapshot.v1.json';
    writeFileSync(join(root, name), JSON.stringify(fileSnapshot(name, records)));
    const before = readFileSync(join(root, name));
    const entriesBefore = readdirSync(root).sort();
    await withExtensionSession([], async ({ command, current, sessions }) => {
      // Rule 39a: a relative locator resolves against the source root.
      await command(`continue --from file ${name}`);
      assert.equal(sessions.length, 2, 'the import replaces the session once');
      const branch = current().entries;
      // Rules 30d, 39c, and 40d: the marker is first and names the source kind and locator.
      assert.equal(branch[0].type, 'custom');
      assert.equal(branch[0].customType, IMPORT);
      assert.equal(branch[0].data.sourceKind, 'file');
      assert.equal(branch[0].data.sourceUrl, name);
      assert.equal(branch[0].data.shareUrl, undefined);
      assert.match(branch[0].data.importedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      assert.equal(new Date(branch[0].data.importedAt).toISOString(), branch[0].data.importedAt);
      // Rules 39i and 39j: roles kept in order, other kinds text-only, empty text skipped.
      const imported = branch.slice(1);
      assert.deepEqual(imported.map(entry => entry.type), ['message', 'message', 'custom_message', 'message']);
      assert.deepEqual(imported.map(entry => entry.type === 'message' ? entry.message.content[0].text : entry.content), [
        'First prompt', 'First answer', '{"command":"ls"}', 'Second answer',
      ]);
      // Rule 32b: every custom message carries the source URL.
      assert.equal(imported[2].customType, name);
      // Rules 33b, 34, 34a, and 40e: no agent turn, no publish, no owner entry.
      assert.deepEqual(current().sent, []);
      assert.equal(branch.some(entry => entry.customType === OWNER), false);
      // Rule 30f: status names the source.
      await command('status');
      assert.ok(current().notifications.at(-1).text.includes(`Source: ${name}`));
      assert.equal(current().notifications.at(-1).text.includes('Source share:'), false);
      // Rule 40a: the source file is byte-identical and the root holds no new file.
      assert.deepEqual(readFileSync(join(root, name)), before);
      assert.deepEqual(readdirSync(root).sort(), entriesBefore);
      assert.equal(sessions.length, 2);
    });
  });
});

test('continue --from file accepts a relative path, an absolute path, and a path with a space (39a, 39k, 40b)', async () => {
  await withFileRoot(async root => {
    writeFileSync(join(root, 'relative.json'), JSON.stringify(fileSnapshot('relative.json')));
    writeFileSync(join(root, 'absolute.json'), JSON.stringify(fileSnapshot('absolute.json')));
    writeFileSync(join(root, 'a file.json'), JSON.stringify(fileSnapshot('a file.json')));
    await withExtensionSession([], async ({ command, current, sessions }) => {
      await command('continue --from file relative.json');
      assert.equal(current().entries[0].data.sourceUrl, 'relative.json');
      await command(`continue --from file ${join(root, 'absolute.json')}`);
      assert.equal(current().entries[0].data.sourceUrl, 'absolute.json');
      // Rule 39k: the locator is the remainder of the argument, so a space is allowed.
      await command('continue --from file a file.json');
      assert.equal(current().entries[0].data.sourceUrl, 'a file.json');
      assert.equal(sessions.length, 4);
    });
  });
});

test('continue --from file accepts a saved https snapshot and keeps its origin (18q, 39, 40b)', async () => {
  await withFileRoot(async root => {
    const locator = 'https://example.test/snapshot.json';
    writeFileSync(join(root, 'saved-https.json'), JSON.stringify(fileSnapshot('ignored', [
      { id: 'r1', kind: 'user', timestamp: 1, text: 'From https' },
    ], { source: { kind: 'https', locator, retrievedAt: '2026-12-03T10:00:00.000Z' } })));
    await withExtensionSession([], async ({ command, current }) => {
      await command('continue --from file saved-https.json');
      const marker = current().entries[0].data;
      assert.equal(marker.sourceKind, 'https');
      assert.equal(marker.sourceUrl, locator);
      assert.equal(marker.shareUrl, undefined);
      assert.equal(current().entries[1].type, 'message');
      assert.equal(current().entries[1].message.content[0].text, 'From https');
    });
  });
});

test('continue --from file rejects a locator outside the root, a subdirectory, an empty locator, and a home directory without a session (39a, 40b)', async () => {
  const outside = mkdtempSync(join(tmpdir(), 'pi-file-outside-'));
  try {
    writeFileSync(join(outside, 'outside.json'), JSON.stringify(fileSnapshot('outside.json')));
    mkdirSync(join(outside, 'sub'));
    writeFileSync(join(outside, 'sub', 'nested.json'), JSON.stringify(fileSnapshot('nested.json')));
    await withFileRoot(async root => {
      await withExtensionSession([], async ({ command, current, sessions }) => {
        for (const locator of [join(outside, 'outside.json'), 'sub/nested.json', '~', '~/outside.json', '']) {
          await command(locator ? `continue --from file ${locator}` : 'continue --from file');
          assert.equal(current().notifications.at(-1).level, 'error', locator);
          assert.match(current().notifications.at(-1).text, /Usage: continue|directly under/, locator);
          assert.equal(sessions.length, 1, locator);
          assert.deepEqual(current().entries, [], locator);
        }
        // A backslash is a separator on Windows and a bare file name on POSIX. Both
        // paths reject it before a session exists, so the message is platform-defined.
        await command('continue --from file sub\\nested.json');
        assert.equal(current().notifications.at(-1).level, 'error');
        assert.equal(sessions.length, 1);
        assert.deepEqual(current().entries, []);
      });
    });
  } finally { rmSync(outside, { recursive: true, force: true }); }
});

test('continue --from file reports a share kind, an unknown kind, and a locator mismatch with no session (4d, 18q, 39, 39c, 40b)', async () => {
  await withFileRoot(async root => {
    writeFileSync(join(root, 'share.json'), JSON.stringify(fileSnapshot('share.json', undefined, {
      source: { kind: 'share', locator: 'A'.repeat(32), retrievedAt: '2026-12-03T10:00:00.000Z' },
    })));
    writeFileSync(join(root, 'unknown.json'), JSON.stringify(fileSnapshot('unknown.json', undefined, {
      source: { kind: 'ftp', locator: 'unknown.json', retrievedAt: '2026-12-03T10:00:00.000Z' },
    })));
    writeFileSync(join(root, 'mismatch.json'), JSON.stringify(fileSnapshot('another.json')));
    await withExtensionSession([], async ({ command, current, sessions }) => {
      const cases = [
        ['share.json', /kind is "share"/],
        ['unknown.json', /source kind is "ftp"/],
        ['mismatch.json', /source locator "another\.json" differs from the file name/],
      ];
      for (const [name, pattern] of cases) {
        await command(`continue --from file ${name}`);
        assert.equal(current().notifications.at(-1).level, 'error', name);
        assert.match(current().notifications.at(-1).text, pattern, name);
        assert.equal(sessions.length, 1, name);
        assert.deepEqual(current().entries, [], name);
      }
    });
  });
});

test('continue --from file requires an absolute directory PI_SHARE_FILE_ROOT (39d, 40c)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-file-root-'));
  const file = join(dir, 'a.json');
  writeFileSync(file, JSON.stringify(fileSnapshot('a.json')));
  const previous = process.env.PI_SHARE_FILE_ROOT;
  try {
    await withExtensionSession([], async ({ command, current, sessions }) => {
      for (const configure of [() => delete process.env.PI_SHARE_FILE_ROOT, () => { process.env.PI_SHARE_FILE_ROOT = 'relative/dir'; }, () => { process.env.PI_SHARE_FILE_ROOT = file; }]) {
        configure();
        await command('continue --from file a.json');
        assert.equal(current().notifications.at(-1).level, 'error');
        assert.match(current().notifications.at(-1).text, /PI_SHARE_FILE_ROOT/);
        assert.equal(sessions.length, 1);
        assert.deepEqual(current().entries, []);
      }
    });
  } finally {
    if (previous === undefined) delete process.env.PI_SHARE_FILE_ROOT; else process.env.PI_SHARE_FILE_ROOT = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('continue --from file reports each source failure and creates no session (39e, 39f, 39g, 40, 40c)', async () => {
  await withFileRoot(async root => {
    writeFileSync(join(root, 'invalid.json'), '{ not json');
    writeFileSync(join(root, 'version.json'), JSON.stringify(fileSnapshot('version.json', undefined, { version: 7 })));
    writeFileSync(join(root, 'empty.json'), JSON.stringify(fileSnapshot('empty.json', [])));
    writeFileSync(join(root, 'field.json'), JSON.stringify(fileSnapshot('field.json', [{ id: 'r1', kind: 'user', timestamp: 1, text: 'x', signature: 's' }])));
    writeFileSync(join(root, 'large.json'), '');
    truncateSync(join(root, 'large.json'), 22 * 1024 * 1024);
    mkdirSync(join(root, 'folder'));
    writeFileSync(join(root, 'many.json'), JSON.stringify(fileSnapshot('many.json',
      Array.from({ length: 2001 }, (_, index) => ({ id: `r${index}`, kind: 'user', timestamp: index, text: `line ${index}` })))));
    await withExtensionSession([], async ({ command, current, sessions }) => {
      const cases = [
        ['missing.json', /file: missing\.json: the file is missing/],
        ['invalid.json', /invalid\.json: the file is not JSON/],
        ['version.json', /version is 7.*supports version 1/],
        ['empty.json', /holds no text to import/],
        ['field.json', /field "signature"/],
        ['large.json', /larger than 22020096 bytes/],
        ['folder', /folder: the locator is not a regular file/],
        ['many.json', /holds 2001 records.*2000/],
      ];
      for (const [name, pattern] of cases) {
        await command(`continue --from file ${name}`);
        assert.equal(current().notifications.at(-1).level, 'error', name);
        assert.match(current().notifications.at(-1).text, pattern, name);
        assert.equal(sessions.length, 1, name);
        assert.deepEqual(current().entries, [], name);
      }
    });
  });
});

// Rule 40c: a link that leaves the source root is an adapter error. Windows needs
// a privilege for this call, so the test skips when the platform refuses.
test('continue --from file rejects a symbolic link outside the source root (18l, 40c)', async (t) => {
  const outside = mkdtempSync(join(tmpdir(), 'pi-file-outside-'));
  try {
    writeFileSync(join(outside, 'outside.json'), JSON.stringify(fileSnapshot('escape.json')));
    await withFileRoot(async root => {
      try { symlinkSync(join(outside, 'outside.json'), join(root, 'escape.json')); }
      catch (error) {
        if (error.code === 'EPERM' || error.code === 'EACCES') return t.skip(`the platform refuses a symbolic link: ${error.code}`);
        throw error;
      }
      await withExtensionSession([], async ({ command, current, sessions }) => {
        await command('continue --from file escape.json');
        assert.equal(current().notifications.at(-1).level, 'error');
        assert.match(current().notifications.at(-1).text, /resolves outside the source root/);
        assert.equal(sessions.length, 1);
      });
    });
  } finally { rmSync(outside, { recursive: true, force: true }); }
});

test('continue --from file needs no PI_SHARE_URL and the grammar reads the rest of the argument (37a, 39b, 39k)', async () => {
  // Rule 39k: a `file` locator holds a space and the three-token count does not apply.
  assert.deepEqual(continueSource('--from file my snapshot.json'), { kind: 'file', locator: 'my snapshot.json' });
  assert.deepEqual(continueSource('  --from   file   a  b.json  '), { kind: 'file', locator: 'a  b.json' });
  for (const argument of ['--from file', '--from file   ']) {
    assert.throws(() => continueSource(argument), /Usage: continue/, argument);
  }
  await withFileRoot(async root => {
    writeFileSync(join(root, 'saved.json'), JSON.stringify(fileSnapshot('saved.json')));
    const previous = process.env.PI_SHARE_URL;
    try {
      await withExtensionSession([], async ({ command, current, sessions }) => {
        delete process.env.PI_SHARE_URL;
        await command('continue --from file saved.json');
        assert.equal(sessions.length, 2);
        assert.equal(current().entries[0].data.sourceKind, 'file');
      });
    } finally {
      if (previous === undefined) delete process.env.PI_SHARE_URL; else process.env.PI_SHARE_URL = previous;
    }
  });
});

// Rules 41 to 41n: `/share save` writes the current branch as one snapshot file
// under the source root. The fake session id is `ext-session-1`, so the rule 10
// file name is `ext-session-1.snapshot.v1.json`.
function saveBranch() {
  return [
    { type: 'message', message: { role: 'user', timestamp: 100, content: 'First prompt' } },
    { type: 'message', message: { role: 'assistant', timestamp: 200, content: [
      { type: 'thinking', thinking: 'Reasoning', signature: 'sig-secret' },
      { type: 'text', text: 'First answer' },
      { type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'pwd' } },
    ] } },
    { type: 'message', message: { role: 'toolResult', toolCallId: 'c1', timestamp: 300, content: [{ type: 'text', text: '/tmp/project' }] } },
    { type: 'message', message: { role: 'user', timestamp: 400, content: 'Second prompt' } },
    { type: 'message', message: { role: 'assistant', timestamp: 500, content: [{ type: 'text', text: 'Second answer' }] } },
    { type: 'custom', customType: OWNER, data: { id: 'x'.repeat(32), ownerKey: 'owner-secret', url: 'http://localhost:1/s/x', server: 'http://localhost:1' } },
    { type: 'compaction', id: 'k1', timestamp: '2026-12-01T00:00:00.000Z', summary: 'Compacted history' },
  ];
}
const SAVE_NAME = 'ext-session-1.snapshot.v1.json';

test('share save writes one snapshot file under the source root and a later import reads it (41, 41c, 41f, 41g, 41i, 41j, 41m, 42, 42a, 42b)', async () => {
  await withFileRoot(async root => {
    await withExtensionSession(saveBranch(), async ({ command, current, sessions, base }) => {
      await command('save');
      // Rules 41c and 42b: exactly one file, named by the session id.
      assert.deepEqual(readdirSync(root), [SAVE_NAME]);
      const raw = readFileSync(join(root, SAVE_NAME), 'utf8');
      const snapshot = JSON.parse(raw);
      // Rules 42a: the rule 1 fields, the rule 2 version, the rule 3 session.
      assert.deepEqual(Object.keys(snapshot).sort(), ['created', 'limits', 'records', 'session', 'source', 'updated', 'version']);
      assert.equal(snapshot.version, 1);
      assert.equal(snapshot.session.id, 'ext-session-1');
      assert.match(snapshot.session.title, /^project — \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      // Rule 41c: the source names the file.
      assert.equal(snapshot.source.kind, 'file');
      assert.equal(snapshot.source.locator, SAVE_NAME);
      assert.match(snapshot.source.retrievedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      // Rule 41g: created and updated come from the record timestamps.
      assert.equal(snapshot.created, new Date(100).toISOString());
      assert.equal(new Date(snapshot.updated).toISOString(), snapshot.updated);
      assert.ok(new Date(snapshot.updated).getTime() >= 500, 'updated covers the last record');
      // Rule 41m and 42a: the rule 7a limits and the branch order.
      assert.deepEqual(snapshot.limits, { maxRecords: 10000, maxRecordBytes: 131072, maxBytes: 20971520 });
      assert.deepEqual(snapshot.records.map(record => record.id), [
        'message:user:100', 'message:assistant:200', 'tool:c1', 'result:c1', 'message:user:400', 'message:assistant:500', 'entry:k1',
      ]);
      assert.equal(snapshot.records[1].thinking, 'Reasoning');
      // Rule 42a: the rule 8 sizes of the written file.
      assert.ok(Buffer.byteLength(raw) <= 21 * 1024 * 1024);
      assert.ok(snapshot.records.every(record => Buffer.byteLength(JSON.stringify(record)) <= 128 * 1024));
      // Rules 41f and 42b: no owner key, owner entry, import marker, draft,
      // image data, signature, or local session path.
      for (const secret of ['owner-secret', 'pi-share-history-owner-v1', 'pi-share-history-import-v1', 'sig-secret', 'pi-share-history-draft']) {
        assert.equal(raw.includes(secret), false, secret);
      }
      // Rules 41 and 42b: nothing is published and no owner entry is written.
      // The branch holds a decoy owner entry, so the save must add none.
      assert.equal(current().entries.filter(entry => entry.customType === OWNER).length, 1);
      assert.equal(current().entries.length, saveBranch().length);
      const directory = await fetch(base + '/api/shares').then(r => r.json());
      assert.equal(directory.length, 0);
      // Rule 41j: the report names the file and the continue command.
      const report = current().notifications.at(-1);
      assert.equal(report.level, 'info');
      assert.ok(report.text.includes(SAVE_NAME));
      assert.ok(report.text.includes(`continue --from file ${SAVE_NAME}`));
      // Rule 42: a later import of that file.
      await command(`continue --from file ${SAVE_NAME}`);
      assert.equal(sessions.length, 2);
      assert.equal(current().entries[0].data.sourceKind, 'file');
      assert.equal(current().entries[0].data.sourceUrl, SAVE_NAME);
      assert.equal(current().entries[1].message.content[0].text, 'First prompt');
      // Rules 41i and 42a: a re-save replaces the same file, and the id is stable.
      const before = readFileSync(join(root, SAVE_NAME));
      await command('save');
      assert.deepEqual(readdirSync(root), [SAVE_NAME]);
      const again = JSON.parse(readFileSync(join(root, SAVE_NAME), 'utf8'));
      assert.equal(again.session.id, 'ext-session-1');
      assert.equal(again.source.locator, SAVE_NAME);
      assert.notEqual(before, readFileSync(join(root, SAVE_NAME)));
      // Rule 41l and 42d: a later branch change leaves the saved file unchanged.
      const frozen = readFileSync(join(root, SAVE_NAME));
      sessions[0].entries.push({ type: 'message', message: { role: 'user', timestamp: 900, content: 'After the save' } });
      assert.deepEqual(readFileSync(join(root, SAVE_NAME)), frozen);
    });
  });
});

test('share save needs no PI_SHARE_URL or PI_SHARE_KEY (41k, 42d)', async () => {
  await withFileRoot(async root => {
    const previous = { url: process.env.PI_SHARE_URL, key: process.env.PI_SHARE_KEY };
    try {
      await withExtensionSession(saveBranch(), async ({ command }) => {
        delete process.env.PI_SHARE_URL;
        delete process.env.PI_SHARE_KEY;
        await command('save');
        assert.deepEqual(readdirSync(root), [SAVE_NAME]);
      });
    } finally {
      if (previous.url === undefined) delete process.env.PI_SHARE_URL; else process.env.PI_SHARE_URL = previous.url;
      if (previous.key === undefined) delete process.env.PI_SHARE_KEY; else process.env.PI_SHARE_KEY = previous.key;
    }
  });
});

test('share save rejects an extra argument and a bad source root with no file (41a, 41b, 42d)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-file-root-'));
  const file = join(dir, 'not-a-dir');
  writeFileSync(file, 'x');
  const previous = process.env.PI_SHARE_FILE_ROOT;
  try {
    await withFileRoot(async root => {
      await withExtensionSession(saveBranch(), async ({ command, current }) => {
        await command('save extra');
        assert.equal(current().notifications.at(-1).level, 'error');
        assert.match(current().notifications.at(-1).text, /Usage: save/);
        assert.deepEqual(readdirSync(root), []);
        for (const configure of [() => delete process.env.PI_SHARE_FILE_ROOT, () => { process.env.PI_SHARE_FILE_ROOT = 'relative/dir'; }, () => { process.env.PI_SHARE_FILE_ROOT = file; }]) {
          configure();
          await command('save');
          assert.equal(current().notifications.at(-1).level, 'error');
          assert.match(current().notifications.at(-1).text, /PI_SHARE_FILE_ROOT/);
          assert.deepEqual(readdirSync(root), []);
        }
      });
    });
  } finally {
    if (previous === undefined) delete process.env.PI_SHARE_FILE_ROOT; else process.env.PI_SHARE_FILE_ROOT = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('share save rejects a branch over 10,000 records and writes no file (41h, 41n, 42, 42c)', async () => {
  const branch = Array.from({ length: 10001 }, (_, index) => ({
    type: 'message', message: { role: 'user', timestamp: index + 1, content: `line ${index}` },
  }));
  await withFileRoot(async root => {
    await withExtensionSession(branch, async ({ command, current }) => {
      // Rule 42c: an existing file stays byte-identical and no temporary file stays behind.
      const decoy = 'previous contents';
      writeFileSync(join(root, SAVE_NAME), decoy);
      await command('save');
      const report = current().notifications.at(-1);
      assert.equal(report.level, 'error');
      assert.match(report.text, new RegExp(`file: ${SAVE_NAME}: the snapshot holds 10001 records; this reader accepts 10000`));
      assert.equal(readFileSync(join(root, SAVE_NAME), 'utf8'), decoy);
      assert.deepEqual(readdirSync(root), [SAVE_NAME]);
    });
  });
});

test('share save succeeds over 2,000 records and names the import limit (41n, 42d)', async () => {
  const branch = Array.from({ length: 2001 }, (_, index) => ({
    type: 'message', message: { role: 'user', timestamp: index + 1, content: `line ${index}` },
  }));
  await withFileRoot(async root => {
    await withExtensionSession(branch, async ({ command, current }) => {
      await command('save');
      const report = current().notifications.at(-1);
      assert.equal(report.level, 'info');
      assert.match(report.text, /holds 2001 records; \/pishare continue imports at most 2000/);
      assert.deepEqual(readdirSync(root), [SAVE_NAME]);
      const snapshot = JSON.parse(readFileSync(join(root, SAVE_NAME), 'utf8'));
      assert.equal(snapshot.records.length, 2001);
    });
  });
});

test('share save digests a Pi session id that fails rule 3a and keeps it stable (41d, 42a, 42d)', async () => {
  await withFileRoot(async root => {
    await withExtensionSession(saveBranch(), async ({ command }) => {
      await command('save');
    }, { sessionId: 'a session id with spaces and !' });
  });
  await withFileRoot(async root => {
    const options = { sessionId: 'a session id with spaces and !' };
    await withExtensionSession(saveBranch(), async ({ command }) => {
      await command('save');
      await command('save');
      const names = readdirSync(root);
      assert.equal(names.length, 1);
      assert.match(names[0], /^[0-9a-f]{64}\.snapshot\.v1\.json$/);
      const snapshot = JSON.parse(readFileSync(join(root, names[0]), 'utf8'));
      assert.equal(snapshot.session.id, names[0].replace('.snapshot.v1.json', ''));
    }, options);
  });
});

test('share save writes an empty branch as a valid snapshot (41g, 42)', async () => {
  await withFileRoot(async root => {
    await withExtensionSession([], async ({ command }) => {
      await command('save');
      const snapshot = JSON.parse(readFileSync(join(root, SAVE_NAME), 'utf8'));
      assert.deepEqual(snapshot.records, []);
      assert.equal(snapshot.created, snapshot.source.retrievedAt);
      assert.equal(snapshot.updated, snapshot.source.retrievedAt);
    });
  });
});

// Rule 19g and 42d: a save never writes through a symbolic link that leaves the
// source root. Windows needs a privilege for this call, so the test skips when
// the platform refuses.
test('share save refuses a symbolic link that leaves the source root (19g, 42d)', async (t) => {
  const outside = mkdtempSync(join(tmpdir(), 'pi-file-outside-'));
  try {
    const target = join(outside, 'target.json');
    writeFileSync(target, 'outside contents');
    await withFileRoot(async root => {
      try { symlinkSync(target, join(root, SAVE_NAME)); }
      catch (error) {
        if (error.code === 'EPERM' || error.code === 'EACCES') return t.skip(`the platform refuses a symbolic link: ${error.code}`);
        throw error;
      }
      await withExtensionSession(saveBranch(), async ({ command, current }) => {
        await command('save');
        assert.equal(current().notifications.at(-1).level, 'error');
        assert.match(current().notifications.at(-1).text, /resolves outside the source root/);
        // The link target is unchanged.
        assert.equal(readFileSync(target, 'utf8'), 'outside contents');
        assert.equal(readdirSync(root).length, 1);
      });
    });
  } finally { rmSync(outside, { recursive: true, force: true }); }
});

// Rule 41f with record-format rule 3: a long summary is truncated with the
// marker, not silently cut.
test('share save truncates a long summary with the truncation marker (41f, record-format 3)', async () => {
  const branch = [{ type: 'compaction', id: 'k1', timestamp: '2026-12-01T00:00:00.000Z', summary: 's'.repeat(25000) }];
  await withFileRoot(async root => {
    await withExtensionSession(branch, async ({ command }) => {
      await command('save');
      const snapshot = JSON.parse(readFileSync(join(root, SAVE_NAME), 'utf8'));
      const text = snapshot.records.find(record => record.id === 'entry:k1').text;
      assert.equal(text.length, 24000 + '\n[truncated by pi-share-history]'.length);
      assert.ok(text.endsWith('\n[truncated by pi-share-history]'));
    });
  });
});

// Rule 3a with record-format rule 3: a live branch capture also truncates a
// long summary with the marker, not a silent cut.
test('a live upload truncates a long summary with the truncation marker (3a, record-format 3)', async () => {
  const branch = [{ type: 'branch_summary', id: 'b1', timestamp: '2026-12-01T00:00:00.000Z', summary: 's'.repeat(25000) }];
  await withExtensionSession(branch, async ({ base, command, current }) => {
    await command('upload');
    const owner = current().entries.find(entry => entry.customType === OWNER).data;
    const published = await fetch(`${base}/api/shares/${owner.id}`).then(response => response.json());
    const text = published.records.find(record => record.id === 'entry:b1').text;
    assert.equal(text.length, 24000 + '\n[truncated by pi-share-history]'.length);
    assert.ok(text.endsWith('\n[truncated by pi-share-history]'));
  });
});

// Rules 42 and 41h with snapshot-contract rule 8: an oversize snapshot fails on
// the record-body budget, distinct from the record-count limit. 900 records of
// 24,000 characters pass the per-record cap and the record count but exceed the
// 20 MiB body budget while staying under the 21 MiB total.
test('share save rejects an oversize snapshot over the record-body budget and writes no file (41h, 42, 42a)', async () => {
  const branch = Array.from({ length: 900 }, (_, index) => ({
    type: 'message', message: { role: 'user', timestamp: index + 1, content: 'a'.repeat(24000) },
  }));
  await withFileRoot(async root => {
    await withExtensionSession(branch, async ({ command, current }) => {
      await command('save');
      const report = current().notifications.at(-1);
      assert.equal(report.level, 'error');
      assert.match(report.text, new RegExp(`file: ${SAVE_NAME}: the record bodies are \\d+ bytes; the limit is 20971520`));
      assert.deepEqual(readdirSync(root), []);
    });
  });
});

// Rule 19e and 42c: a failed write removes the temporary file and leaves an
// existing file byte-identical. The `__testFail` seam injects the failure after
// the temporary file exists, so the cleanup path runs.
test('share save removes the temporary file when the write fails (19e, 42c)', async () => {
  const { __testFail } = await import('../extension/adapters/file-destination.mjs');
  await withFileRoot(async root => {
    await withExtensionSession(saveBranch(), async ({ command, current }) => {
      const existing = 'previous contents';
      writeFileSync(join(root, SAVE_NAME), existing);
      __testFail.write = true;
      try {
        await command('save');
      } finally {
        __testFail.write = false;
      }
      const report = current().notifications.at(-1);
      assert.equal(report.level, 'error');
      assert.match(report.text, new RegExp(`file: ${SAVE_NAME}: the file cannot be written`));
      // No temporary file stays behind and the existing file is byte-identical.
      assert.deepEqual(readdirSync(root), [SAVE_NAME]);
      assert.equal(readFileSync(join(root, SAVE_NAME), 'utf8'), existing);
    });
  });
});

// Rules 43 to 44f: `/share continue --from jira` reads one attachment through
// the fake broker and replaces the session, or reports an error and creates no
// session. The tests never reach a live Jira instance (rule 44).
const JIRA_LOCATOR = 'https://jira.example.test/browse/PROJ-1';

test('continue --from jira imports a named attachment with the source marker and text only (43, 43d, 43g, 43j, 43k, 43l, 44, 44d, 44e)', async () => {
  const records = [
    { id: 'r1', kind: 'user', timestamp: 1, text: 'First prompt' },
    { id: 'r2', kind: 'assistant', timestamp: 2, text: 'First answer' },
    { id: 'r3', kind: 'tool', timestamp: 3, text: '{"command":"ls"}' },
    { id: 'r4', kind: 'user', timestamp: 4, text: '   ' },
    { id: 'r5', kind: 'assistant', timestamp: 5, text: 'Second answer' },
  ];
  await withJira({ content: jiraContent(records) }, async (jira) => {
    await withExtensionSession([], async ({ base, command, current, sessions }) => {
      // Rule 43d: this kind needs no PI_SHARE_URL.
      delete process.env.PI_SHARE_URL;
      await command('continue --from jira https://jira.example.test/browse/PROJ-1#report.snapshot.v1.json');
      assert.equal(sessions.length, 2, 'the import replaces the session once');
      const branch = current().entries;
      // Rules 30d and 44e: the marker is first and names the source kind and locator.
      assert.equal(branch[0].type, 'custom');
      assert.equal(branch[0].customType, IMPORT);
      assert.equal(branch[0].data.sourceKind, 'jira');
      assert.equal(branch[0].data.sourceUrl, 'PROJ-1/report.snapshot.v1.json');
      assert.equal(branch[0].data.shareUrl, undefined);
      assert.match(branch[0].data.importedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      assert.equal(new Date(branch[0].data.importedAt).toISOString(), branch[0].data.importedAt);
      // Rules 43k and 43l: roles kept in order, other kinds text-only, empty text skipped.
      const imported = branch.slice(1);
      assert.deepEqual(imported.map(entry => entry.type), ['message', 'message', 'custom_message', 'message']);
      assert.deepEqual(imported.map(entry => entry.type === 'message' ? entry.message.content[0].text : entry.content), [
        'First prompt', 'First answer', '{"command":"ls"}', 'Second answer',
      ]);
      // Rule 32b: every custom message carries the source URL.
      assert.equal(imported[2].customType, 'PROJ-1/report.snapshot.v1.json');
      // Rules 33b, 34, 34a, and 44e: no agent turn, no publish, no owner entry.
      assert.deepEqual(current().sent, []);
      assert.equal(branch.some(entry => entry.customType === OWNER), false);
      // Rule 44d: the import sends no request to the service.
      assert.deepEqual(await fetch(base + '/api/shares').then(r => r.json()), []);
      // Rules 29f and 44d: one broker call, the locator as the one argument, no credential.
      assert.deepEqual(jira.readBrokerLog(), [['PROJ-1/report.snapshot.v1.json']]);
      assert.equal(JSON.stringify(jira.readBrokerLog()).includes(JIRA_TOKEN), false);
      assert.equal(JSON.stringify(branch).includes(JIRA_TOKEN), false);
      assert.equal(JSON.stringify(branch).includes('extension-test-team-key-at-least-24-characters'), false);
      // Rule 30f: status names the source.
      await command('status');
      assert.ok(current().notifications.at(-1).text.includes('Source: PROJ-1/report.snapshot.v1.json'));
    });
  });
});

test('continue --from jira resolves one candidate and keeps a percent-encoded fragment literal (43b, 44)', async () => {
  await withJira({ candidate: 'unique.snapshot.v1.json' }, async (jira) => {
    await withExtensionSession([], async ({ command, current, sessions }) => {
      // Rule 18u: without a fragment the broker resolves the unique candidate.
      await command('continue --from jira https://jira.example.test/browse/PROJ-1');
      assert.equal(sessions.length, 2);
      assert.equal(current().entries[0].data.sourceUrl, 'PROJ-1/unique.snapshot.v1.json');
      assert.deepEqual(jira.readBrokerLog(), [['PROJ-1']]);
      // Rule 43b: the fragment name is the exact text after the first `#` and is never percent-decoded.
      await command('continue --from jira https://jira.example.test/browse/PROJ-1#literal%20name.snapshot.v1.json');
      assert.equal(sessions.length, 3);
      assert.equal(current().entries[0].data.sourceUrl, 'PROJ-1/literal%20name.snapshot.v1.json');
      assert.deepEqual(jira.readBrokerLog().at(-1), ['PROJ-1/literal%20name.snapshot.v1.json']);
    });
  });
});

test('continue --from jira reports broker failures and creates no session (18u, 43g, 44, 44a, 44c)', async () => {
  const cases = [
    ['an ambiguous ticket', 'the ticket holds 2 candidate attachments'],
    ['a missing ticket', 'the ticket is missing'],
    ['a missing attachment', 'the attachment is missing'],
    ['an authentication failure', 'the broker is not authenticated'],
    ['a ticket with no candidate', 'the ticket holds no candidate attachment'],
  ];
  await withExtensionSession([], async ({ command, current, sessions }) => {
    for (const [name, error] of cases) {
      await withJira({ mode: 'fail', error }, async () => {
        await command('continue --from jira https://jira.example.test/browse/PROJ-1');
        assert.equal(current().notifications.at(-1).level, 'error', name);
        assert.match(current().notifications.at(-1).text, new RegExp(`the broker reported: ${error}`), name);
        assert.equal(sessions.length, 1, name);
        assert.deepEqual(current().entries, [], name);
      });
    }
  });
});

test('continue --from jira rejects malformed broker output with no session (18w, 44c)', async () => {
  await withExtensionSession([], async ({ command, current, sessions }) => {
    for (const mode of ['not-json', 'array', 'wrong-type', 'missing-field', 'wrong-issue', 'wrong-attachment', 'nonzero']) {
      await withJira({ mode }, async () => {
        await command('continue --from jira https://jira.example.test/browse/PROJ-1#report.snapshot.v1.json');
        assert.equal(current().notifications.at(-1).level, 'error', mode);
        assert.equal(sessions.length, 1, mode);
        assert.deepEqual(current().entries, [], mode);
      });
    }
    // Rule 29f: a broker that does not exit is stopped after the timeout.
    __testTimeout.ms = 200;
    try {
      await withJira({ mode: 'hang' }, async () => {
        await command('continue --from jira https://jira.example.test/browse/PROJ-1');
        assert.equal(current().notifications.at(-1).level, 'error');
        assert.match(current().notifications.at(-1).text, /did not exit within 200 ms/);
        assert.equal(sessions.length, 1);
        assert.deepEqual(current().entries, []);
      });
    } finally { __testTimeout.ms = undefined; }
  });
});

test('continue --from jira reports content failures and creates no session (18y, 43h, 43i, 44a)', async () => {
  await withExtensionSession([], async ({ command, current, sessions }) => {
    const cases = [
      ['an unknown snapshot version', { content: jiraContent(undefined, { version: 9 }) }, /version is 9; this reader supports version 1/],
      ['a content body that is not a snapshot', { content: { foo: 1 } }, /version is missing; this reader supports version 1/],
      ['an oversized content body', { mode: 'huge' }, /larger than 22020096 bytes/],
      ['a record count over the limit', {
        content: jiraContent(Array.from({ length: 2001 }, (_, index) => ({ id: `r${index}`, kind: 'user', timestamp: index, text: `line ${index}` }))),
      }, /holds 2001 records.*2000/],
      ['no non-empty record text', { content: jiraContent([{ id: 'r1', kind: 'user', timestamp: 1, text: '   ' }]) }, /holds no text to import/],
    ];
    for (const [name, setup, pattern] of cases) {
      await withJira(setup, async () => {
        await command('continue --from jira https://jira.example.test/browse/PROJ-1#report.snapshot.v1.json');
        assert.equal(current().notifications.at(-1).level, 'error', name);
        assert.match(current().notifications.at(-1).text, pattern, name);
        assert.equal(sessions.length, 1, name);
        assert.deepEqual(current().entries, [], name);
      });
    }
  });
});

test('continue --from jira requires a valid site URL and broker path and starts no broker (43e, 43f, 44b)', async () => {
  await withJira({}, async (jira) => {
    await withExtensionSession([], async ({ command, current, sessions }) => {
      const sites = [undefined, 'http://jira.example.test', 'jira.example.test', 'https://jira.example.test/browse', 'https://jira.example.test?x=1', 'https://jira.example.test#frag', 'https://user:pw@jira.example.test'];
      for (const site of sites) {
        if (site === undefined) delete process.env.PI_SHARE_JIRA_SITE; else process.env.PI_SHARE_JIRA_SITE = site;
        await command('continue --from jira https://jira.example.test/browse/PROJ-1');
        assert.equal(current().notifications.at(-1).level, 'error', String(site));
        assert.match(current().notifications.at(-1).text, /PI_SHARE_JIRA_SITE/, String(site));
        assert.equal(sessions.length, 1, String(site));
        assert.equal(jira.brokerStarted(), false, String(site));
      }
      process.env.PI_SHARE_JIRA_SITE = JIRA_SITE;
      for (const broker of [undefined, 'relative/broker.mjs']) {
        if (broker === undefined) delete process.env.PI_SHARE_JIRA_BROKER; else process.env.PI_SHARE_JIRA_BROKER = broker;
        await command('continue --from jira https://jira.example.test/browse/PROJ-1');
        assert.equal(current().notifications.at(-1).level, 'error', String(broker));
        assert.match(current().notifications.at(-1).text, /PI_SHARE_JIRA_BROKER/, String(broker));
        assert.equal(sessions.length, 1, String(broker));
        assert.equal(jira.brokerStarted(), false, String(broker));
      }
    });
  });
});

test('continue --from jira rejects other locator forms with no session and no broker start (43b, 43c, 44b)', async () => {
  await withJira({}, async (jira) => {
    await withExtensionSession([], async ({ command, current, sessions }) => {
      const locators = [
        'https://other.example.test/browse/PROJ-1',
        'https://jira.example.test:8443/browse/PROJ-1',
        'https://jira.example.test/browse/PROJ-1?x=1',
        'https://jira.example.test/browse/proj-1',
        'https://jira.example.test/browse/PROJ-1/',
        'https://jira.example.test/issues/PROJ-1',
        'https://user:pw@jira.example.test/browse/PROJ-1',
        'http://jira.example.test/browse/PROJ-1',
        'PROJ-1',
        'not a url',
        'https://jira.example.test/browse/PROJ-1#bad/name',
        'https://jira.example.test/browse/PROJ-1#..',
        'https://jira.example.test/browse/PROJ-1#',
      ];
      for (const locator of locators) {
        await command(`continue --from jira ${locator}`);
        assert.equal(current().notifications.at(-1).level, 'error', locator);
        assert.match(current().notifications.at(-1).text, /Usage: continue|site origin/, locator);
        assert.equal(sessions.length, 1, locator);
        assert.deepEqual(current().entries, [], locator);
        assert.equal(jira.brokerStarted(), false, locator);
      }
    });
  });
});

test('the jira grammar reads the remainder of the argument and rejects an unknown kind (37, 37a, 43a)', () => {
  assert.deepEqual(continueSource(`--from jira ${JIRA_LOCATOR}`), { kind: 'jira', locator: JIRA_LOCATOR });
  assert.deepEqual(continueSource(`  --from   jira   ${JIRA_LOCATOR}  `), { kind: 'jira', locator: JIRA_LOCATOR });
  for (const argument of ['--from jira', '--from jira   ']) {
    assert.throws(() => continueSource(argument), /Usage: continue/, argument);
  }
  assert.throws(() => continueSource('--from jirax https://example.test/'), /Unknown source kind "jirax"/);
});

// Rules 45 to 46k: `/share push jira` attaches the current branch to a Jira
// ticket through the fake broker, or reports an error and changes nothing. The
// tests never reach a live Jira instance (rule 46).
const PUSH_NAME = 'ext-session-1.snapshot.v1.json';

test('share push jira attaches the branch as one snapshot and a later import reads it (45, 45a, 45e, 45f, 45g, 45j, 45k, 46, 46a, 46h, 46i, 46j)', async () => {
  await withJira({ flow: 'write', store: true }, async (jira) => {
    await withExtensionSession(saveBranch(), async ({ base, command, current, sessions }) => {
      // Rule 46i: the push needs no service URL and no upload key.
      const previous = { url: process.env.PI_SHARE_URL, key: process.env.PI_SHARE_KEY };
      delete process.env.PI_SHARE_URL;
      delete process.env.PI_SHARE_KEY;
      try {
        await command('push jira https://jira.example.test/browse/PROJ-1');
        // Rules 45k and 46j: the report names the issue key, the attachment
        // name, and the continue command for the ticket.
        const report = current().notifications.at(-1);
        assert.equal(report.level, 'info');
        assert.ok(report.text.includes('PROJ-1'), report.text);
        assert.ok(report.text.includes(PUSH_NAME), report.text);
        assert.ok(report.text.includes(`continue --from jira ${JIRA_SITE}/browse/PROJ-1#${PUSH_NAME}`), report.text);
        // Rules 45e and 46a: one broker call, the locator as the one argument,
        // and no credential in the argument.
        const confirm = current().confirms.at(-1);
        assert.ok(confirm.some(arg => String(arg).includes('PROJ-1')));
        assert.ok(confirm.some(arg => String(arg).includes(PUSH_NAME)));
        assert.deepEqual(jira.readBrokerLog(), [[`PROJ-1/${PUSH_NAME}`]]);
        assert.equal(JSON.stringify(jira.readBrokerLog()).includes(JIRA_TOKEN), false);
        // Rules 46h and 46j: the pushed attachment is one valid snapshot that
        // holds no secret.
        const ticket = jira.readStore()['PROJ-1'];
        assert.ok(Array.isArray(ticket) && ticket.length === 1);
        assert.equal(ticket[0].attachmentName, PUSH_NAME);
        const snapshot = ticket[0].content;
        assert.deepEqual(Object.keys(snapshot).sort(), ['created', 'limits', 'records', 'session', 'source', 'updated', 'version']);
        assert.equal(snapshot.version, 1);
        assert.equal(snapshot.session.id, 'ext-session-1');
        assert.match(snapshot.session.title, /^project — \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
        assert.equal(snapshot.source.kind, 'jira');
        assert.equal(snapshot.source.locator, `PROJ-1/${PUSH_NAME}`);
        assert.match(snapshot.source.retrievedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
        assert.equal(snapshot.created, new Date(100).toISOString());
        assert.deepEqual(snapshot.limits, { maxRecords: 10000, maxRecordBytes: 131072, maxBytes: 20971520 });
        assert.deepEqual(snapshot.records.map(record => record.id), [
          'message:user:100', 'message:assistant:200', 'tool:c1', 'result:c1', 'message:user:400', 'message:assistant:500', 'entry:k1',
        ]);
        assert.equal(snapshot.records[1].thinking, 'Reasoning');
        const raw = JSON.stringify(snapshot);
        for (const secret of ['owner-secret', JIRA_TOKEN, 'extension-test-team-key-at-least-24-characters', 'pi-share-history-owner-v1', 'pi-share-history-import-v1', 'sig-secret', 'pi-share-history-draft']) {
          assert.equal(raw.includes(secret), false, secret);
        }
        // Rules 45, 45l, and 46h: nothing is published, no owner entry is
        // written, no live updates start, and the local session is unchanged.
        assert.equal(current().entries.filter(entry => entry.customType === OWNER).length, 1);
        assert.equal(current().entries.length, saveBranch().length);
        assert.deepEqual(await fetch(base + '/api/shares').then(r => r.json()), []);
        // Rule 46: a later import from that ticket.
        process.env.PI_SHARE_FAKE_BROKER_FLOW = 'read';
        await command(`continue --from jira https://jira.example.test/browse/PROJ-1#${PUSH_NAME}`);
        assert.equal(sessions.length, 2);
        assert.equal(current().entries[0].data.sourceKind, 'jira');
        assert.equal(current().entries[0].data.sourceUrl, `PROJ-1/${PUSH_NAME}`);
        assert.equal(current().entries[1].message.content[0].text, 'First prompt');
        assert.deepEqual(jira.readBrokerLog().at(-1), [`PROJ-1/${PUSH_NAME}`]);
      } finally {
        if (previous.url === undefined) delete process.env.PI_SHARE_URL; else process.env.PI_SHARE_URL = previous.url;
        if (previous.key === undefined) delete process.env.PI_SHARE_KEY; else process.env.PI_SHARE_KEY = previous.key;
      }
    });
  });
});

test('a repeated push replaces the attachment and keeps the other attachments (19n, 45f, 46b, 46k)', async () => {
  await withJira({ flow: 'write', store: true }, async (jira) => {
    // A decoy attachment from another session stays on the ticket.
    writeFileSync(jira.store, JSON.stringify({ 'PROJ-1': [{ attachmentName: 'decoy.snapshot.v1.json', content: { version: 1 } }] }));
    await withExtensionSession(saveBranch(), async ({ command, current }) => {
      await command('push jira https://jira.example.test/browse/PROJ-1');
      assert.deepEqual(jira.readBrokerLog(), [[`PROJ-1/${PUSH_NAME}`]]);
      // Rule 46k: session.id stays the same across two pushes.
      current().entries.push({ type: 'message', message: { role: 'user', timestamp: 900, content: 'After the first push' } });
      await command('push jira https://jira.example.test/browse/PROJ-1');
      assert.deepEqual(jira.readBrokerLog(), [[`PROJ-1/${PUSH_NAME}`], [`PROJ-1/${PUSH_NAME}`]]);
      // Rule 19n and 46b: exactly one attachment with the name, and the other
      // attachments stay.
      const ticket = jira.readStore()['PROJ-1'];
      assert.equal(ticket.length, 2);
      const pushed = ticket.filter(att => att.attachmentName === PUSH_NAME);
      assert.equal(pushed.length, 1);
      assert.equal(pushed[0].content.session.id, 'ext-session-1');
      assert.ok(pushed[0].content.records.some(record => record.text === 'After the first push'));
      assert.ok(ticket.some(att => att.attachmentName === 'decoy.snapshot.v1.json' && att.content.version === 1));
      // Rule 45f: a later change to the session does not change the attachment
      // until the publisher pushes again.
      const frozen = JSON.stringify(jira.readStore());
      current().entries.push({ type: 'message', message: { role: 'user', timestamp: 901, content: 'After the second push' } });
      assert.equal(JSON.stringify(jira.readStore()), frozen);
    });
  });
});

test('share push rejects grammar and locator errors with no broker start (45a, 45b, 45c, 46d, 46e)', async () => {
  await withJira({ flow: 'write', store: true }, async (jira) => {
    await withExtensionSession([], async ({ command, current, sessions }) => {
      const cases = [
        'push',
        'push jira',
        'push confluence https://jira.example.test/browse/PROJ-1',
        'push jira https://jira.example.test/browse/PROJ-1#frag.snapshot.v1.json',
        'push jira https://jira.example.test/browse/PROJ-1#',
        'push jira https://other.example.test/browse/PROJ-1',
        'push jira https://jira.example.test:8443/browse/PROJ-1',
        'push jira https://jira.example.test/browse/PROJ-1?x=1',
        'push jira https://jira.example.test/browse/proj-1',
        'push jira https://jira.example.test/browse/PROJ-1/',
        'push jira https://user:pw@jira.example.test/browse/PROJ-1',
        'push jira http://jira.example.test/browse/PROJ-1',
        'push jira PROJ-1',
      ];
      for (const action of cases) {
        await command(action);
        assert.equal(current().notifications.at(-1).level, 'error', action);
        assert.match(current().notifications.at(-1).text, /Usage: push jira <ticket URL>|site origin/, action);
        assert.equal(sessions.length, 1, action);
        assert.equal(jira.brokerStarted(), false, action);
      }
    });
  });
});

test('share push starts no broker when the publisher declines the confirmation (45e, 46d)', async () => {
  await withJira({ flow: 'write', store: true }, async (jira) => {
    await withExtensionSession(saveBranch(), async ({ command, current }) => {
      await command('push jira https://jira.example.test/browse/PROJ-1');
      // Rule 45e: the confirmation named the issue key and the attachment name.
      const confirm = current().confirms.at(-1);
      assert.ok(confirm.some(arg => String(arg).includes('PROJ-1')));
      assert.ok(confirm.some(arg => String(arg).includes(PUSH_NAME)));
      assert.equal(current().notifications.length, 0);
      assert.equal(jira.brokerStarted(), false);
      assert.deepEqual(jira.readStore(), {});
      assert.equal(current().entries.length, saveBranch().length);
    }, { confirm: async () => false });
  });
});

test('share push requires the Jira configuration and starts no broker (45d, 43e, 43f, 46f)', async () => {
  await withJira({ flow: 'write', store: true }, async (jira) => {
    await withExtensionSession([], async ({ command, current }) => {
      const sites = [undefined, 'http://jira.example.test', 'jira.example.test', 'https://jira.example.test/browse', 'https://jira.example.test?x=1', 'https://jira.example.test#frag', 'https://user:pw@jira.example.test'];
      for (const site of sites) {
        if (site === undefined) delete process.env.PI_SHARE_JIRA_SITE; else process.env.PI_SHARE_JIRA_SITE = site;
        await command('push jira https://jira.example.test/browse/PROJ-1');
        assert.equal(current().notifications.at(-1).level, 'error', String(site));
        assert.match(current().notifications.at(-1).text, /PI_SHARE_JIRA_SITE/, String(site));
        assert.equal(jira.brokerStarted(), false, String(site));
      }
      process.env.PI_SHARE_JIRA_SITE = JIRA_SITE;
      for (const broker of [undefined, 'relative/broker.mjs']) {
        if (broker === undefined) delete process.env.PI_SHARE_JIRA_BROKER; else process.env.PI_SHARE_JIRA_BROKER = broker;
        await command('push jira https://jira.example.test/browse/PROJ-1');
        assert.equal(current().notifications.at(-1).level, 'error', String(broker));
        assert.match(current().notifications.at(-1).text, /PI_SHARE_JIRA_BROKER/, String(broker));
        assert.equal(jira.brokerStarted(), false, String(broker));
      }
    });
  });
});

test('share push reports each broker failure and leaves the session unchanged (19o, 19q, 45l, 46c, 46g, 46i)', async () => {
  const failures = [
    ['a missing ticket', { mode: 'fail', error: 'the ticket PROJ-9 is missing' }, /the broker reported: the ticket PROJ-9 is missing/],
    ['a permission failure', { mode: 'fail', error: 'the broker has no permission to attach files' }, /the broker reported: the broker has no permission to attach files/],
    ['an upload failure', { mode: 'fail', error: 'the upload failed' }, /the broker reported: the upload failed/],
    ['a snapshot size that the site rejects', { mode: 'fail', error: 'the site rejects the snapshot size' }, /the broker reported: the site rejects the snapshot size/],
    ['output that is not JSON', { mode: 'not-json' }, /the broker result is not JSON/],
    ['a wrong field type', { mode: 'wrong-type' }, /field "issueKey" is a number/],
    ['a missing required field', { mode: 'missing-field' }, /field "attachmentName" is missing/],
    ['a wrong issueKey', { mode: 'wrong-issue' }, /broker issue key "OTHER-9" differs from the locator issue key/],
    ['a wrong attachmentName', { mode: 'wrong-attachment' }, /broker attachment name "other\.json" differs from the locator attachment name/],
    ['a non-zero broker exit', { mode: 'nonzero' }, /the broker exited with status 3/],
    ['a zero exit status with no result', { mode: 'no-result' }, /the broker returned no result/],
  ];
  for (const [name, setup, pattern] of failures) {
    await withJira({ flow: 'write', store: true, ...setup }, async () => {
      await withExtensionSession(saveBranch(), async ({ command, current }) => {
        const before = JSON.stringify(current().entries);
        await command('push jira https://jira.example.test/browse/PROJ-1');
        assert.equal(current().notifications.at(-1).level, 'error', name);
        assert.match(current().notifications.at(-1).text, pattern, name);
        // Rule 46i: a failed push leaves the local session unchanged.
        assert.equal(JSON.stringify(current().entries), before, name);
      });
    });
  }
  // Rule 46g: a broker that does not exit is stopped after the timeout.
  __testWriteTimeout.ms = 200;
  try {
    await withJira({ flow: 'write', store: true, mode: 'hang' }, async () => {
      await withExtensionSession(saveBranch(), async ({ command, current }) => {
        await command('push jira https://jira.example.test/browse/PROJ-1');
        assert.equal(current().notifications.at(-1).level, 'error');
        assert.match(current().notifications.at(-1).text, /did not exit within 200 ms/);
      });
    });
  } finally { __testWriteTimeout.ms = undefined; }
});

test('share push rejects an oversize snapshot and a branch over 10,000 records with no broker start (45h, 45i, 46k)', async () => {
  await withJira({ flow: 'write', store: true }, async (jira) => {
    const cases = [
      ['an oversize snapshot', Array.from({ length: 900 }, (_, index) => ({ type: 'message', message: { role: 'user', timestamp: index + 1, content: 'a'.repeat(24000) } })), /the record bodies are \d+ bytes; the limit is 20971520/],
      ['a branch over 10,000 records', Array.from({ length: 10001 }, (_, index) => ({ type: 'message', message: { role: 'user', timestamp: index + 1, content: `line ${index}` } })), /holds 10001 records; this reader accepts 10000/],
    ];
    for (const [name, branch, pattern] of cases) {
      await withExtensionSession(branch, async ({ command, current }) => {
        await command('push jira https://jira.example.test/browse/PROJ-1');
        assert.equal(current().notifications.at(-1).level, 'error', name);
        assert.match(current().notifications.at(-1).text, new RegExp(`jira: PROJ-1/${PUSH_NAME}: `), name);
        assert.match(current().notifications.at(-1).text, pattern, name);
        // Rules 45h and 45i: the broker never started.
        assert.equal(jira.brokerStarted(), false, name);
      });
    }
  });
});

test('share push succeeds over 2,000 records and names the import limit (45i, 46k)', async () => {
  const branch = Array.from({ length: 2001 }, (_, index) => ({ type: 'message', message: { role: 'user', timestamp: index + 1, content: `line ${index}` } }));
  await withJira({ flow: 'write', store: true }, async (jira) => {
    await withExtensionSession(branch, async ({ command, current }) => {
      await command('push jira https://jira.example.test/browse/PROJ-1');
      const report = current().notifications.at(-1);
      assert.equal(report.level, 'info');
      assert.match(report.text, /holds 2001 records; \/pishare continue imports at most 2000/);
      const snapshot = jira.readStore()['PROJ-1'][0].content;
      assert.equal(snapshot.records.length, 2001);
      // Rule 46k with rule 41e: the title holds the directory name and an ISO
      // 8601 timestamp.
      assert.match(snapshot.session.title, /^project — \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    });
  });
});
