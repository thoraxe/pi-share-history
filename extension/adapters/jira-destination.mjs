// The `jira` destination adapter. It writes one snapshot through a local
// credential broker as one attachment on a Jira ticket. Rules 19j to 19t, 29,
// 29f, 29g, 30, 4h, 10, and 26 of `.ai/spec/what/snapshot-contract.md` apply,
// with rules 45 to 45l of `share-lifecycle.md`. The adapter sends no HTTP
// request and no credential.

import { spawn } from 'node:child_process';
import { MAX_SNAPSHOT_BYTES, printable, validateSnapshot } from '../snapshot.mjs';
import { AdapterError, attachmentNameError, brokerField } from './jira-source.mjs';

export const ADAPTER_KIND = 'jira';
// Rule 29f: the broker stops after 5 seconds.
export const TIMEOUT_MS = 5000;
// Test-only timeout seam, like `__testTimeout` in the `jira` source adapter.
// The extension never reads or writes this object, so production always uses
// the 5 s stop. A test sets `ms` to keep the suite fast.
export const __testTimeout = { ms: undefined };
// Rule 8: the record bodies serialize to at most 20 MiB.
const MAX_RECORD_BODY_BYTES = 20 * 1024 * 1024;
// Rule 4h: the issue key form of the locator.
const ISSUE_KEY = /^[A-Z][A-Z0-9]+-[0-9]+$/;

// Rules 19k and 4h: the destination locator holds the issue key, a `/`, and
// the attachment name.
function parseLocator(locator) {
  const value = String(locator ?? '');
  const shown = printable(value) || 'the locator';
  const slash = value.indexOf('/');
  const issueKey = slash === -1 ? value : value.slice(0, slash);
  if (!ISSUE_KEY.test(issueKey)) {
    throw new AdapterError(shown, 'the locator must hold "<issue key>/<attachment name>"');
  }
  const attachmentName = slash === -1 ? undefined : value.slice(slash + 1);
  const nameFailure = attachmentNameError(attachmentName);
  if (nameFailure) throw new AdapterError(shown, nameFailure);
  return { issueKey, attachmentName };
}

// Rules 19j to 19t and 29a to 30: one broker call, one argument, the snapshot
// as JSON on standard input, a 5-second stop, and one result or one adapter
// error. `options` carries the configured `broker` path and the test seams.
export function writeSnapshot(locator, snapshot, options = {}) {
  let parsed;
  try { parsed = parseLocator(locator); }
  catch (error) { return Promise.reject(error); }
  const shown = printable(String(locator));

  return new Promise((resolve, reject) => {
    let timer;
    let settled = false;
    const settle = fn => value => { if (settled) return; settled = true; clearTimeout(timer); fn(value); };
    const broker = options.broker;
    if (typeof broker !== 'string' || !broker) { settle(reject)(new AdapterError(shown, 'the broker path is missing from configuration')); return; }
    const timeoutMs = options.timeoutMs ?? __testTimeout.ms ?? TIMEOUT_MS;

    // Rule 19t: the adapter sets the source kind and the source locator and
    // changes no other snapshot field.
    const body = {
      ...snapshot,
      source: { kind: ADAPTER_KIND, locator: String(locator), retrievedAt: snapshot?.source?.retrievedAt },
    };

    // Rules 19s and 25: validate the whole snapshot before the broker starts,
    // so a limit failure starts no broker and writes no attachment. Rules 6
    // and 6a run inside `validateSnapshot`; rules 6b and 8 add the id and byte
    // budgets.
    let buffer;
    try {
      validateSnapshot(body);
      // Rule 19k with rule 10: the attachment name is the file name of the
      // snapshot session id.
      if (parsed.attachmentName !== `${body.session.id}.snapshot.v1.json`) {
        throw new Error(`the attachment name must equal "${printable(`${body.session.id}.snapshot.v1.json`)}"`);
      }
      // Rule 6b: every record id must be unique.
      const ids = new Set();
      for (const [index, record] of body.records.entries()) {
        if (ids.has(record.id)) throw new Error(`records[${index}] repeats the record id "${printable(record.id)}"`);
        ids.add(record.id);
      }
      // Rule 8: the snapshot serializes to at most 21 MiB, and the record
      // bodies to at most 20 MiB.
      buffer = Buffer.from(JSON.stringify(body));
      if (buffer.length > MAX_SNAPSHOT_BYTES) {
        throw new Error(`the snapshot is ${buffer.length} bytes; the limit is ${MAX_SNAPSHOT_BYTES}`);
      }
      let bodyBytes = 0;
      for (const record of body.records) bodyBytes += Buffer.byteLength(JSON.stringify(record));
      if (bodyBytes > MAX_RECORD_BODY_BYTES) {
        throw new Error(`the record bodies are ${bodyBytes} bytes; the limit is ${MAX_RECORD_BODY_BYTES}`);
      }
    } catch (error) {
      settle(reject)(error instanceof AdapterError ? error : new AdapterError(shown, String(error?.message || error)));
      return;
    }

    // Rules 29f and 19l: no shell, and the locator as the one argument.
    let child;
    try { child = spawn(broker, [String(locator)], { shell: false, stdio: ['pipe', 'pipe', 'pipe'] }); }
    catch (error) { settle(reject)(new AdapterError(shown, `the broker cannot start: ${error.code || error.message}`)); return; }
    child.on('error', error => settle(reject)(new AdapterError(shown, `the broker cannot start: ${error.code || error.message}`)));

    // Rule 29f: stop the broker after the timeout.
    timer = setTimeout(() => {
      child.kill('SIGKILL');
      settle(reject)(new AdapterError(shown, `the broker did not exit within ${timeoutMs} ms`));
    }, timeoutMs);
    timer.unref?.();

    // Rule 29g: the snapshot as JSON on standard input. A broker that exits
    // without reading it fails on its own result, so the write error is
    // ignored here.
    child.stdin.on('error', () => {});
    child.stdin.end(buffer);

    const chunks = []; let bytes = 0;
    child.stdout.on('data', chunk => {
      bytes += chunk.length;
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
        // Rules 19q and 29g: a broker exit status other than zero is an
        // adapter error.
        if (code !== 0) throw new AdapterError(shown, `the broker exited with ${code === null ? `signal ${signal}` : `status ${code}`}`);
        // Rule 29g: a zero exit status without a result is an adapter error.
        const raw = Buffer.concat(chunks).toString('utf8');
        if (!raw.trim()) throw new Error('the broker returned no result');
        let result;
        try { result = JSON.parse(raw); }
        catch { throw new Error('the broker result is not JSON'); }
        if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('the broker result is not a JSON object');
        if (typeof result.ok !== 'boolean') throw new Error('the broker result field "ok" is missing or is not a boolean');
        if (!result.ok) {
          // Rules 19o and 19p: a broker failure becomes the adapter error.
          throw new Error(`the broker reported: ${printable(brokerField(result, 'error', 'string'))}`);
        }
        // Rules 19p and 19q: the success shape.
        const issueKey = brokerField(result, 'issueKey', 'string');
        const attachmentName = brokerField(result, 'attachmentName', 'string');
        // Rule 19r: the broker result names the locator that was written.
        if (issueKey !== parsed.issueKey) throw new Error(`the broker issue key "${printable(issueKey)}" differs from the locator issue key`);
        if (attachmentName !== parsed.attachmentName) throw new Error(`the broker attachment name "${printable(attachmentName)}" differs from the locator attachment name`);
        // Rule 19: the result holds the locator and the boolean `ok`.
        settle(resolve)({ locator: String(locator), ok: true });
      } catch (error) {
        settle(reject)(error instanceof AdapterError ? error : new AdapterError(shown, String(error?.message || error)));
      }
    });
  });
}
