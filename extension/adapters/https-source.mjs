// The `https` source adapter. It sends one credential-free `GET` for snapshot
// `v1` and returns one validated snapshot. Rules 18d to 18j, 23a, 24, and 26 of
// `.ai/spec/what/snapshot-contract.md` apply.

import { request } from 'node:https';
import { MAX_SNAPSHOT_BYTES, SNAPSHOT_MEDIA_TYPE, assertMediaType, canonicalLocator, printable, validateSnapshot } from '../snapshot.mjs';

export const ADAPTER_KIND = 'https';
// Test-only trust seam. The extension imports this module but never reads or
// writes this object, so production uses the default trust store and accepts
// only a certificate that verifies. A test sets `ca` to its fixture CA.
export const __testTrust = { ca: undefined };
// Rule 18h: the read stops after 5 seconds.
export const TIMEOUT_MS = 5000;

// Rule 26: an adapter error names the adapter kind and the locator, without a
// credential, query string, or fragment, and holds no credential.
export class AdapterError extends Error {
  constructor(locator, detail) { super(`${ADAPTER_KIND}: ${locator}: ${detail}`); this.name = 'AdapterError'; this.locator = locator; }
}

// Rule 18g and 18j: one request, a 21 MiB read cap, and an error that stops the
// read whole. `options` carries test seams only: `ca` and `timeoutMs`.
export function readSnapshot(locator, options = {}) {
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
  // Rule 26: the adapter canonicalizes its own locator, so a request and an
  // error can hold no credential, query string, or fragment. A locator that
  // fails canonicalization is named by origin and path only.
  try { locator = canonicalLocator(locator); }
  catch (error) {
    let named = 'the locator';
    try { const raw = new URL(String(locator)); named = printable(`${raw.protocol}//${raw.host}${raw.pathname}`); } catch { /* keep the placeholder */ }
    return Promise.reject(new AdapterError(named, error.message));
  }
  return new Promise((resolve, reject) => {
    let url;
    try { url = new URL(locator); }
    catch { reject(new AdapterError(locator, 'the locator is not an absolute URL')); return; }
    // Rule 18e: this kind uses HTTPS on every origin, including loopback.
    if (url.protocol !== 'https:') { reject(new AdapterError(locator, 'the request must use the https scheme')); return; }
    const fail = detail => reject(new AdapterError(locator, detail));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`the read did not finish within ${timeoutMs} ms`)), timeoutMs);
    timer.unref?.();
    const done = fn => { clearTimeout(timer); fn(); };
    // A timeout and a network failure both reach `error`, so name the abort reason.
    const failure = error => {
      const reason = controller.signal.aborted ? controller.signal.reason : undefined;
      return reason?.message || error?.message || String(error);
    };
    let settled = false;
    const settle = (fn, value) => { if (settled) return; settled = true; done(() => fn(value)); };

    const req = request({
      method: 'GET',
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port || 443,
      path: `${url.pathname}${url.search}`,
      // Rule 18d: no credential, and the snapshot media type in `Accept`.
      headers: { Accept: SNAPSHOT_MEDIA_TYPE },
      signal: controller.signal,
      ...(options.ca ?? __testTrust.ca ? { ca: options.ca ?? __testTrust.ca } : {}),
    }, response => {
      // Rule 18f: a response other than 200 is an adapter error that names the status.
      if (response.statusCode !== 200) {
        response.resume();
        settle(fail, `the response status is ${response.statusCode}; the adapter accepts only 200`);
        return;
      }
      try { assertMediaType(response.headers['content-type']); }
      catch (error) { response.resume(); settle(fail, error.message); return; }
      // Rule 18g: stop the read above 21 MiB and return no partial snapshot.
      const chunks = []; let bytes = 0;
      response.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > MAX_SNAPSHOT_BYTES) {
          response.destroy();
          settle(fail, `the response body is larger than ${MAX_SNAPSHOT_BYTES} bytes`);
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => {
        if (settled) return;
        let body;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
        catch { settle(fail, 'the response body is not JSON'); return; }
        // Rule 18i: a body that is not a JSON object is an adapter error.
        if (!body || typeof body !== 'object' || Array.isArray(body)) { settle(fail, 'the response body is not a JSON object'); return; }
        let snapshot;
        try { snapshot = validateSnapshot(body); }
        catch (error) { settle(fail, error.message); return; }
        // Rule 4d: an unsupported kind is an error that names the kind.
        if (snapshot.source.kind !== ADAPTER_KIND) { settle(fail, `the snapshot source kind is "${printable(snapshot.source.kind)}"; this adapter reads "${ADAPTER_KIND}"`); return; }
        // Rule 37g: the snapshot names the locator that was read.
        if (snapshot.source.locator !== locator) { settle(fail, `the snapshot source locator "${printable(snapshot.source.locator)}" differs from the locator`); return; }
        settle(resolve, snapshot);
      });
      response.on('error', error => settle(fail, failure(error)));
    });
    req.on('error', error => settle(fail, failure(error)));
    req.end();
  });
}
