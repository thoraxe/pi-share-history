// The `jira` source adapter. It reads one attachment through a local
// credential broker and returns one validated snapshot. Rules 18s to 18z, 29,
// 29a to 30, 4h, and 26 of `.ai/spec/what/snapshot-contract.md` apply. The
// adapter sends no HTTP request and no credential.

import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { MAX_SNAPSHOT_BYTES, printable, validateSnapshot } from '../snapshot.mjs';

export const ADAPTER_KIND = 'jira';
// Rules 29f and 29h: the broker stops after 60 seconds.
export const TIMEOUT_MS = 60000;
// Test-only timeout seam, like `__testTrust` in the `https` source adapter.
// The extension never reads or writes this object, so production always uses
// the 60 s stop. A test sets `ms` to keep the suite fast.
export const __testTimeout = { ms: undefined };
// Rule 8: the record bodies serialize to at most 20 MiB.
const MAX_RECORD_BODY_BYTES = 20 * 1024 * 1024;
// Rules 3a and 4h: the form of a session id that needs no digest, and the
// issue key form of the locator.
const SESSION_ID = /^[A-Za-z0-9_-]{1,64}$/;
const ISSUE_KEY = /^[A-Z][A-Z0-9]+-[0-9]+$/;
// Rule 4c: an ISO 8601 string in UTC with a `Z` suffix.
const ISO_Z = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

// Rule 26: an adapter error names the adapter kind and the locator and holds no
// credential.
export class AdapterError extends Error {
  constructor(locator, detail) { super(`${ADAPTER_KIND}: ${locator}: ${detail}`); this.name = 'AdapterError'; this.locator = locator; }
}

// Rule 4h: a bare attachment file name.
export function attachmentNameError(name) {
  if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
    return 'the attachment name must be a bare file name';
  }
  return undefined;
}

// Rules 18t and 4h: the locator holds the issue key, or the issue key, a `/`,
// and the attachment name.
function parseLocator(locator) {
  const value = String(locator ?? '');
  const shown = printable(value) || 'the locator';
  const slash = value.indexOf('/');
  const issueKey = slash === -1 ? value : value.slice(0, slash);
  const attachmentName = slash === -1 ? undefined : value.slice(slash + 1);
  if (!ISSUE_KEY.test(issueKey)) {
    throw new AdapterError(shown, 'the locator must hold an issue key, or "<issue key>/<attachment name>"');
  }
  if (slash !== -1) {
    const nameFailure = attachmentNameError(attachmentName);
    if (nameFailure) throw new AdapterError(shown, nameFailure);
  }
  return { issueKey, attachmentName };
}

// Rules 18v, 19p, and 30: a broker result field must exist with the right type.
// The caller wraps the thrown message in the adapter error of rule 26.
export function brokerField(result, field, type) {
  const value = result[field];
  const ok = type === 'object' ? Boolean(value) && typeof value === 'object' && !Array.isArray(value) : typeof value === type;
  if (ok) return value;
  const article = type === 'object' ? 'an' : 'a';
  const received = value === undefined ? 'missing' : Array.isArray(value) ? 'an array' : `a ${typeof value}`;
  throw new Error(`the broker result field "${field}" is ${received}; it must be ${article} ${type}`);
}

// Rules 3d, 3f, and 18z: the session id is the SHA-256 hex digest of the
// source identity when the identity does not match rule 3a. The identity is
// the configured site origin, the issue key, and the attachment name, joined
// with a newline in the listed order.
function sessionIdOf(siteOrigin, issueKey, attachmentName) {
  const identity = [siteOrigin, issueKey, attachmentName].join('\n');
  if (SESSION_ID.test(identity)) return identity;
  return createHash('sha256').update(identity, 'utf8').digest('hex');
}

// Rules 29f and 29i: start the broker without a shell. The locator is the one
// argument. A broker script, a path that ends in `.js` or in `.mjs`, starts
// through `process.execPath`, the Node executable that runs the extension; its
// arguments are the broker path and the locator. A broker executable starts
// directly.
export function startBroker(broker, locator) {
  const script = /\.(?:js|mjs)$/i.test(broker);
  const command = script ? process.execPath : broker;
  const args = script ? [broker, String(locator)] : [String(locator)];
  return spawn(command, args, { shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
}

// Rules 18s to 18z and 29a to 30: one broker call, one argument, a 60-second
// stop, and one validated snapshot or one adapter error. `options` carries the
// configured `broker` path, the configured `siteOrigin`, and the test seams.
export function readSnapshot(locator, options = {}) {
  let parsed;
  try { parsed = parseLocator(locator); }
  catch (error) { return Promise.reject(error); }
  const shown = printable(String(locator));

  return new Promise((resolve, reject) => {
    let timer;
    let settled = false;
    const settle = fn => value => { if (settled) return; settled = true; clearTimeout(timer); fn(value); };
    const timeoutMs = options.timeoutMs ?? __testTimeout.ms ?? TIMEOUT_MS;

    const broker = options.broker;
    if (typeof broker !== 'string' || !broker) { settle(reject)(new AdapterError(shown, 'the broker path is missing from configuration')); return; }
    if (typeof options.siteOrigin !== 'string' || !options.siteOrigin) { settle(reject)(new AdapterError(shown, 'the configured site origin is missing')); return; }

    // Rules 29f and 29i: no shell, the locator as the one argument, and a
    // broker script started through the Node executable.
    let child;
    try { child = startBroker(broker, locator); }
    catch (error) { settle(reject)(new AdapterError(shown, `the broker cannot start: ${error.code || error.message}`)); return; }
    child.on('error', error => settle(reject)(new AdapterError(shown, `the broker cannot start: ${error.code || error.message}`)));
    // Rule 29j: a source read gives the broker an empty standard input.
    child.stdin.on('error', () => {});
    child.stdin.end('');

    // Rules 29f and 29h: stop the broker after the timeout.
    timer = setTimeout(() => {
      child.kill('SIGKILL');
      settle(reject)(new AdapterError(shown, `the broker did not exit within ${timeoutMs} ms`));
    }, timeoutMs);
    timer.unref?.();

    const chunks = []; let bytes = 0;
    child.stdout.on('data', chunk => {
      bytes += chunk.length;
      // Rule 8: stop the read above 21 MiB and return no partial snapshot.
      if (bytes > MAX_SNAPSHOT_BYTES) {
        child.kill('SIGKILL');
        settle(reject)(new AdapterError(shown, `the broker output is larger than ${MAX_SNAPSHOT_BYTES} bytes`));
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.resume();

    child.on('close', (code, signal) => {
      try {
        // Rule 18w: a broker exit status other than zero is an adapter error.
        if (code !== 0) throw new AdapterError(shown, `the broker exited with ${code === null ? `signal ${signal}` : `status ${code}`}`);
        let result;
        try { result = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
        catch { throw new Error('the broker result is not JSON'); }
        if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('the broker result is not a JSON object');
        if (typeof result.ok !== 'boolean') throw new Error('the broker result field "ok" is missing or is not a boolean');
        if (!result.ok) {
          // Rules 18u and 18v: a broker failure becomes the adapter error.
          throw new Error(`the broker reported: ${printable(brokerField(result, 'error', 'string'))}`);
        }
        // Rules 18v and 18w: the success shape.
        const issueKey = brokerField(result, 'issueKey', 'string');
        const attachmentName = brokerField(result, 'attachmentName', 'string');
        const retrievedAt = brokerField(result, 'retrievedAt', 'string');
        const content = brokerField(result, 'content', 'object');
        if (!ISO_Z.test(retrievedAt)) throw new Error('the broker result field "retrievedAt" is not an ISO 8601 UTC string with a Z suffix');
        // Rule 18x: the broker result names the locator that was read.
        if (issueKey !== parsed.issueKey) throw new Error(`the broker issue key "${printable(issueKey)}" differs from the locator issue key`);
        if (parsed.attachmentName !== undefined && attachmentName !== parsed.attachmentName) {
          throw new Error(`the broker attachment name "${printable(attachmentName)}" differs from the locator attachment name`);
        }
        const nameFailure = attachmentNameError(attachmentName);
        if (nameFailure) throw new Error(nameFailure);

        // Rule 18y: the content is validated as a snapshot before any field is
        // used. A rejection returns no partial snapshot.
        try { validateSnapshot(content); }
        catch (error) { throw new Error(error.message); }
        // Rule 6b: every record id must be unique.
        const ids = new Set();
        for (const [index, record] of content.records.entries()) {
          if (ids.has(record.id)) throw new Error(`records[${index}] repeats the record id "${printable(record.id)}"`);
          ids.add(record.id);
        }
        let bodyBytes = 0;
        for (const record of content.records) bodyBytes += Buffer.byteLength(JSON.stringify(record));
        if (bodyBytes > MAX_RECORD_BODY_BYTES) {
          throw new Error(`the record bodies are ${bodyBytes} bytes; the limit is ${MAX_RECORD_BODY_BYTES}`);
        }

        // Rules 18y, 18z, 5, 5a, and 7a: build the returned snapshot from the
        // content records. The session id comes from the source identity, and
        // the source names the attachment that the broker read.
        const records = content.records;
        const stamps = records.map(record => record.timestamp).filter(value => Number.isFinite(value));
        settle(resolve)({
          version: 1,
          session: {
            id: sessionIdOf(options.siteOrigin, parsed.issueKey, attachmentName),
            title: `${parsed.issueKey}: ${attachmentName}`.slice(0, 200),
          },
          source: { kind: ADAPTER_KIND, locator: `${parsed.issueKey}/${attachmentName}`, retrievedAt },
          created: stamps.length ? new Date(Math.min(...stamps)).toISOString() : retrievedAt,
          updated: stamps.length ? new Date(Math.max(...stamps)).toISOString() : retrievedAt,
          records,
          limits: { maxRecords: 10000, maxRecordBytes: 131072, maxBytes: 20971520 },
        });
      } catch (error) {
        settle(reject)(error instanceof AdapterError ? error : new AdapterError(shown, String(error?.message || error)));
      }
    });
  });
}
