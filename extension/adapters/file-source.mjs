// The `file` source adapter. It reads one file under a configured source root
// and returns one validated snapshot. Rules 18k to 18q, 4e, and 26 of
// `.ai/spec/what/snapshot-contract.md` apply. The adapter never writes.

import { open, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, sep } from 'node:path';
import { MAX_SNAPSHOT_BYTES, printable, validateSnapshot } from '../snapshot.mjs';

export const ADAPTER_KIND = 'file';
// Rules 4a and 18q: a saved snapshot keeps its origin, so every `v1` kind is known.
export const KNOWN_KINDS = ['share', 'https', 'jira', 'file'];
const CHUNK_BYTES = 64 * 1024;

// Rule 26: an adapter error names the adapter kind and the locator and holds no
// credential. Rule 4d: an unsupported source kind names the received value in
// place of the adapter kind.
export class AdapterError extends Error {
  constructor(locator, detail, kind = ADAPTER_KIND) {
    super(`${kind}: ${locator}: ${detail}`);
    this.name = 'AdapterError';
    this.locator = locator;
  }
}

const inside = (root, target) => target === root || target.startsWith(root.endsWith(sep) ? root : root + sep);

// Rule 18k, 18l, and 18o: resolve one file under the root, then read it with a
// 21 MiB cap. `options.root` is the configured source root. A failure returns
// no partial snapshot.
export async function readSnapshot(locator, options = {}) {
  // Rule 4e: the locator is a bare file name, so no read leaves the root.
  const name = String(locator ?? '');
  const shown = printable(name) || 'the locator';
  if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\') || name.startsWith('~') || isAbsolute(name)) {
    throw new AdapterError(shown, 'the locator must be a bare file name with no directory');
  }
  const root = options.root;
  if (typeof root !== 'string' || !isAbsolute(root)) throw new AdapterError(shown, 'the source root is missing or is not an absolute path');

  // Rule 18l: resolve a symbolic link before the read. Rule 18m: a missing file
  // or an unresolved link is an adapter error that names the locator.
  let target;
  try { target = await realpath(join(root, name)); }
  catch (error) { throw new AdapterError(shown, `the file is missing or cannot be resolved: ${error.code || error.message}`); }
  const realRoot = await realpath(root).catch(() => root);
  if (!inside(realRoot, target)) throw new AdapterError(shown, 'the file resolves outside the source root');

  // Rule 18m: the source must be a regular file whose bytes the adapter can read.
  let info;
  try { info = await stat(target); }
  catch (error) { throw new AdapterError(shown, `the file cannot be read: ${error.code || error.message}`); }
  if (!info.isFile()) throw new AdapterError(shown, 'the locator is not a regular file');
  // Rule 18o: an oversize file fails whole, before the read.
  if (info.size > MAX_SNAPSHOT_BYTES) throw new AdapterError(shown, `the file is larger than ${MAX_SNAPSHOT_BYTES} bytes`);

  // Rule 18n: one read-only handle. No create, move, or delete.
  let buffer;
  try {
    const handle = await open(target, 'r');
    try {
      const chunks = [];
      let bytes = 0;
      const chunk = Buffer.alloc(CHUNK_BYTES);
      for (;;) {
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
        if (!bytesRead) break;
        bytes += bytesRead;
        // Rule 18o: stop the read above the cap and return no partial snapshot.
        if (bytes > MAX_SNAPSHOT_BYTES) throw new AdapterError(shown, `the file is larger than ${MAX_SNAPSHOT_BYTES} bytes`);
        chunks.push(Buffer.from(chunk.subarray(0, bytesRead)));
      }
      buffer = Buffer.concat(chunks);
    } finally { await handle.close(); }
  } catch (error) {
    if (error instanceof AdapterError) throw error;
    throw new AdapterError(shown, `the file cannot be read: ${error.code || error.message}`);
  }

  // Rule 18p: the file must be UTF-8 JSON and a JSON object.
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(buffer); }
  catch { throw new AdapterError(shown, 'the file is not UTF-8'); }
  let body;
  try { body = JSON.parse(text); }
  catch { throw new AdapterError(shown, 'the file is not JSON'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new AdapterError(shown, 'the file is not a JSON object');

  // Rule 25a: the source adapter validates the snapshot it returns.
  let snapshot;
  try { snapshot = validateSnapshot(body); }
  catch (error) { throw new AdapterError(shown, error.message); }

  // Rule 18q: any known kind is accepted and its source fields stay unchanged.
  const kind = snapshot.source.kind;
  if (!KNOWN_KINDS.includes(kind)) {
    throw new AdapterError(shown, `the snapshot source kind is "${printable(kind)}"; this reader does not support it`, printable(kind));
  }
  // Rule 18q: a `file` snapshot names the file that the adapter read.
  if (kind === ADAPTER_KIND && snapshot.source.locator !== name) {
    throw new AdapterError(shown, `the snapshot source locator "${printable(snapshot.source.locator)}" differs from the file name`);
  }
  return snapshot;
}
