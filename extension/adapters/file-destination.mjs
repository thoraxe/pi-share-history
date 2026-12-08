// The `file` destination adapter. It writes one complete snapshot `v1` file
// under the configured source root and replaces an existing file with the same
// name. Rules 19d to 19i, 10, and 26 of `.ai/spec/what/snapshot-contract.md`
// apply, with rules 41c to 41n of `share-lifecycle.md`.

import { createHash } from 'node:crypto';
import { open, realpath, rename, rm, stat } from 'node:fs/promises';
import { isAbsolute, join, sep } from 'node:path';
import { MAX_SNAPSHOT_BYTES, validateSnapshot } from '../snapshot.mjs';
import { AdapterError } from './file-source.mjs';

// Rule 8: the record bodies serialize to at most 20 MiB.
export const MAX_RECORD_BODY_BYTES = 20 * 1024 * 1024;
// Rule 3a: the form of a session id that needs no digest.
const SESSION_ID = /^[A-Za-z0-9_-]{1,64}$/;

// Test seam, like `__testTrust` in the `https` source adapter. When `write` is
// true, the write of the temporary file fails, so a test drives the cleanup that
// rule 19e requires. Production leaves it false.
export const __testFail = { write: false };

const inside = (root, target) => target === root || target.startsWith(root.endsWith(sep) ? root : root + sep);

// Rules 19f and 41d: the session id is the local session identity, or its
// SHA-256 hex digest when the value does not match rule 3a. The digest is
// deterministic, so one session always saves under one name.
export function savedSessionId(sessionId) {
  const value = String(sessionId ?? '');
  if (SESSION_ID.test(value)) return value;
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

// Rule 19: the result holds the locator and the boolean `ok`. Rule 19d: the
// file name is the destination locator and the publisher passes no locator and
// no credential.
export async function writeSnapshot(snapshot, { root, sessionId } = {}) {
  const id = savedSessionId(sessionId);
  // Rule 10: a stored snapshot file is named `<session id>.snapshot.v1.json`.
  const name = `${id}.snapshot.v1.json`;
  const shown = name;
  if (typeof root !== 'string' || !isAbsolute(root)) {
    throw new AdapterError(shown, 'the source root is missing or is not an absolute path');
  }
  let realRoot;
  try { realRoot = await realpath(root); }
  catch (error) { throw new AdapterError(shown, `the source root cannot be resolved: ${error.code || error.message}`); }

  // Rule 19f: the adapter sets the source kind, the locator, and the session id.
  // Rule 41g: the command supplies `retrievedAt`.
  const body = {
    ...snapshot,
    session: { ...snapshot?.session, id },
    source: { kind: 'file', locator: name, retrievedAt: snapshot?.source?.retrievedAt },
  };

  // Rule 19h: validate the whole snapshot before any write, so a limit failure
  // writes no file and changes no existing file. Rules 6 and 6a run inside
  // `validateSnapshot`; rules 8 and 41n add the byte budgets.
  try { validateSnapshot(body); }
  catch (error) { throw new AdapterError(shown, error.message); }
  const buffer = Buffer.from(JSON.stringify(body));
  if (buffer.length > MAX_SNAPSHOT_BYTES) {
    throw new AdapterError(shown, `the snapshot is ${buffer.length} bytes; the limit is ${MAX_SNAPSHOT_BYTES}`);
  }
  let bodyBytes = 0;
  for (const record of body.records) bodyBytes += Buffer.byteLength(JSON.stringify(record));
  if (bodyBytes > MAX_RECORD_BODY_BYTES) {
    throw new AdapterError(shown, `the record bodies are ${bodyBytes} bytes; the limit is ${MAX_RECORD_BODY_BYTES}`);
  }

  const target = join(root, name);
  // Rule 19g: write inside the source root and never through a symbolic link
  // that leaves it. A directory in the place of the file is an error.
  try {
    const info = await stat(target);
    if (info.isDirectory()) throw new AdapterError(shown, 'the target is a directory');
    const resolved = await realpath(target);
    if (!inside(realRoot, resolved)) throw new AdapterError(shown, 'the target resolves outside the source root');
  } catch (error) {
    if (error instanceof AdapterError) throw error;
    // A missing target is the normal first save. Any other failure surfaces on
    // the write below.
  }

  // Rule 19e: one complete file through one temporary file, renamed onto the
  // target. A failure removes the temporary file and writes no partial file.
  const temp = join(root, `.${name}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`);
  try {
    const handle = await open(temp, 'wx');
    try {
      if (__testFail.write) throw new Error('injected write failure');
      await handle.write(buffer);
    } finally { await handle.close(); }
    await rename(temp, target);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    if (error instanceof AdapterError) throw error;
    throw new AdapterError(shown, `the file cannot be written: ${error.code || error.message}`);
  }
  return { locator: name, ok: true };
}
