#!/usr/bin/env node
// The reference Jira broker CLI (`.ai/spec/what/jira-broker.md`). It implements
// the broker contract of `.ai/spec/what/snapshot-contract.md` rules 18u, 18v,
// and 19m to 19p against Jira Cloud REST v2. The `jira` source and destination
// adapters start it as a local process under rules 29 to 30.
//
// Interface (rules 4, 4a, 5, and 6): the locator is the one argument. An empty
// standard input names a read. Standard input that is not empty names a write,
// and holds the snapshot as JSON. The broker prints one JSON result to standard
// output and exits with status zero, also for a failure result.
//
// The broker holds the Atlassian credential (ADR 0018). It reads it from one
// JSON config file (rules 18 to 22) and never prints it (rule 7).

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { request } from 'node:https';
import { randomBytes } from 'node:crypto';

// Rules 9a and 12 of `snapshot-contract.md`: the canonical media type of a
// snapshot. The broker compares the type and subtype and ignores parameters.
const SNAPSHOT_MEDIA_TYPE = 'application/vnd.pi-share.snapshot.v1+json';
// Rule 13: stop a download when the attachment body exceeds 21 MiB.
const MAX_ATTACHMENT_BYTES = 21 * 1024 * 1024;
// Rule 23a: the media host of the redirect target. The entry
// `PI_SHARE_JIRA_MEDIA_HOST` overrides it. The extension does not read it.
const DEFAULT_MEDIA_HOST = 'api.media.atlassian.com';
// Rule 4h of `snapshot-contract.md`: the issue key and the bare attachment name.
const ISSUE_KEY = /^[A-Z][A-Z0-9]+-[0-9]+$/;

// Rule 6: one broker result on standard output, exit status zero always.
const send = value => { process.stdout.write(JSON.stringify(value)); };
const fail = error => { send({ ok: false, error }); process.exit(0); };

// Rule 12 with `snapshot-contract.md` rule 9a: compare the type and subtype and
// ignore media-type parameters.
const mediaTypeOf = value => String(value ?? '').split(';')[0].trim().toLowerCase();

// Rules 4 and 5: the locator forms. A read accepts the issue key alone or the
// rule 4h form. A write accepts only the rule 4h form.
function parseLocator(locator, { requireName }) {
  const value = String(locator ?? '');
  const slash = value.indexOf('/');
  const issueKey = slash === -1 ? value : value.slice(0, slash);
  if (!ISSUE_KEY.test(issueKey)) {
    fail(`the locator must hold ${requireName ? '"<issue key>/<attachment name>"' : 'an issue key, or "<issue key>/<attachment name>"'}`);
  }
  const attachmentName = slash === -1 ? undefined : value.slice(slash + 1);
  if (requireName && attachmentName === undefined) {
    fail('the write locator must hold "<issue key>/<attachment name>"');
  }
  if (attachmentName !== undefined && (!attachmentName || attachmentName === '.' || attachmentName === '..' || attachmentName.includes('/') || attachmentName.includes('\\'))) {
    fail('the attachment name must be a bare file name');
  }
  return { issueKey, attachmentName };
}

// Rules 18 to 22: one JSON config file with `site`, `email`, and `token`. The
// default path sits in the user home directory. `PI_SHARE_JIRA_BROKER_CONFIG`
// overrides the path. A missing file, invalid JSON, or an invalid value is a
// failure result that names the problem. The broker never prompts.
function loadConfig() {
  const override = process.env.PI_SHARE_JIRA_BROKER_CONFIG;
  if (override !== undefined && !isAbsolute(override)) {
    fail(`PI_SHARE_JIRA_BROKER_CONFIG must hold an absolute path; it holds "${override}"`);
  }
  const path = override ?? join(homedir(), '.pi-share-history', 'jira-broker.json');
  let raw;
  try { raw = readFileSync(path, 'utf8'); }
  catch { fail(`the config file is missing: ${path}`); }
  let value;
  try { value = JSON.parse(raw); }
  catch { fail(`the config file is not JSON: ${path}`); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail(`the config file must hold a JSON object with the fields "site", "email", and "token": ${path}`);
  }
  for (const field of ['email', 'token']) {
    if (typeof value[field] !== 'string' || !value[field]) {
      fail(`the config field "${field}" must be a non-empty string: ${path}`);
    }
  }
  let site;
  try { site = new URL(value.site); }
  catch { fail(`the config field "site" must be an absolute HTTPS URL: ${path}`); }
  if (site.protocol !== 'https:') fail(`the config field "site" must use the https scheme: ${path}`);
  if (site.username || site.password || site.search || site.hash) {
    fail(`the config field "site" must hold no user info, query string, or fragment: ${path}`);
  }
  if (site.pathname !== '/') fail(`the config field "site" must hold no path: ${path}`);
  return { site, siteOrigin: site.origin, siteHost: site.host, email: value.email, token: value.token };
}

// Rule 23a: the media host. An unset entry keeps the default. A set entry must
// hold exactly a host: a host name or address with an optional port, and no
// scheme, path, query string, or fragment. An entry that is empty, is not a
// host, or equals the host of `site` is a failure result that names the entry.
function loadMediaHost(config) {
  const entry = process.env.PI_SHARE_JIRA_MEDIA_HOST;
  if (entry === undefined) return DEFAULT_MEDIA_HOST;
  let host;
  try { host = new URL(`https://${entry}`).host; }
  catch { fail(`PI_SHARE_JIRA_MEDIA_HOST must hold a host name; it holds "${entry}"`); }
  if (host !== entry.toLowerCase()) {
    fail(`PI_SHARE_JIRA_MEDIA_HOST must hold a host name; it holds "${entry}"`);
  }
  if (host === config.siteHost) {
    fail(`PI_SHARE_JIRA_MEDIA_HOST must not equal the host of site; it holds "${entry}"`);
  }
  return host;
}

// One HTTPS request that returns status, headers, and body. The default trust
// store verifies the certificate (rule 9). `node:https` follows no redirect, so
// a 3xx response arrives as a status. `maxBytes` stops the download above the
// rule 13 cap and returns no partial body.
function performRequest(url, { method, headers = {}, body, maxBytes }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const ok = value => { if (!settled) { settled = true; resolve(value); } };
    const bad = error => { if (!settled) { settled = true; reject(error); } };
    const outgoing = request(url, { method, headers }, response => {
      const chunks = []; let bytes = 0; let overSize = false;
      response.on('data', chunk => {
        bytes += chunk.length;
        // Rule 13: stop the download above 21 MiB and return no partial body.
        if (maxBytes !== undefined && bytes > maxBytes) {
          overSize = true;
          response.destroy();
          ok({ status: response.statusCode, headers: response.headers, overSize });
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => ok({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks), overSize }));
      response.on('error', error => bad(error));
    });
    outgoing.on('error', error => bad(error));
    if (body !== undefined) outgoing.end(body); else outgoing.end();
  });
}

// Rule 9: one request to the site origin with the email address and the API
// token as Basic authentication credentials. The credential goes to no other
// origin.
function siteRequest(config, { method, path, headers = {}, body, maxBytes }) {
  const url = new URL(path, config.site);
  const authorization = 'Basic ' + Buffer.from(`${config.email}:${config.token}`, 'utf8').toString('base64');
  return performRequest(url, { method, headers: { Authorization: authorization, ...headers }, body, maxBytes });
}

// Rules 11b and 11c: one credential-free GET to the redirect target.
function mediaRequest(url, maxBytes) {
  return performRequest(url, { method: 'GET', maxBytes });
}

// Rule 17: each status becomes a failure result that names its case. These
// cases apply to a response from the site origin. A 404 is a missing ticket or
// a missing attachment. A 401 is an authentication failure. A 403 is a
// permission failure. Another error status, also a redirect this broker does
// not follow (`snapshot-contract.md` rule 29k), is a transport failure.
function statusError(status, missing) {
  if (status === 404) return `the ${missing} is missing`;
  if (status === 401) return `authentication failed: the site returned status 401`;
  if (status === 403) return `permission failed: the site returned status 403`;
  if (status >= 300 && status < 400) return `transport failure: the site returned a redirect (status ${status}); the broker follows no redirect`;
  return `transport failure: the site returned status ${status}`;
}

// Rule 10: list the ticket attachments.
async function listAttachments(config, issueKey) {
  const listed = await siteRequest(config, { method: 'GET', path: `/rest/api/2/issue/${encodeURIComponent(issueKey)}?fields=attachment` });
  if (listed.status !== 200) fail(statusError(listed.status, `ticket ${issueKey}`));
  let issue;
  try { issue = JSON.parse(listed.body.toString('utf8')); }
  catch { fail('the issue response from the site is not JSON'); }
  const attachments = issue?.fields?.attachment;
  if (!Array.isArray(attachments)) fail('the issue response holds no attachment array');
  return attachments;
}

// Rules 2, 10 to 13, and 18u and 18v: resolve the attachment, download its
// body from the `content` URI, and print one read result.
async function readFlow(locator, config, mediaHost) {
  const { issueKey, attachmentName } = parseLocator(locator, { requireName: false });
  const attachments = await listAttachments(config, issueKey);

  // Rule 18u: the named attachment, or the unique `.snapshot.v1.json`
  // candidate when the locator names none.
  let chosen;
  if (attachmentName !== undefined) {
    chosen = attachments.find(attachment => attachment?.filename === attachmentName);
    if (!chosen) fail(`the attachment "${attachmentName}" is missing on ticket ${issueKey}`);
  } else {
    const candidates = attachments.filter(attachment => typeof attachment?.filename === 'string' && attachment.filename.endsWith('.snapshot.v1.json'));
    if (candidates.length === 0) fail(`the ticket ${issueKey} holds no candidate attachment`);
    if (candidates.length > 1) fail(`the ticket ${issueKey} holds ${candidates.length} candidate attachments`);
    chosen = candidates[0];
  }

  // Rule 11: the `content` URI must be an absolute HTTPS URI on the site
  // origin, so the credential travels only to the site origin.
  let contentUri;
  try { contentUri = new URL(String(chosen.content ?? '')); }
  catch { fail('the attachment content URI is not an absolute URL'); }
  if (contentUri.protocol !== 'https:') fail('the attachment content URI must use the https scheme');
  if (contentUri.username || contentUri.password || contentUri.search || contentUri.hash) {
    fail('the attachment content URI must hold no user info, query string, or fragment');
  }
  if (contentUri.origin !== config.siteOrigin) {
    fail(`the attachment content URI origin "${contentUri.origin}" differs from the site origin "${config.siteOrigin}"`);
  }

  // Rule 12: reject an attachment whose `mimeType` metadata value is not the
  // snapshot media type. The media type of the download response is not
  // checked. `snapshot-contract.md` rule 9a applies: compare the type and the
  // subtype and ignore media-type parameters.
  const metadataType = mediaTypeOf(chosen.mimeType);
  if (metadataType !== SNAPSHOT_MEDIA_TYPE) {
    fail(`the attachment media type is ${metadataType || 'missing'}; the broker accepts ${SNAPSHOT_MEDIA_TYPE}`);
  }

  const first = await siteRequest(config, { method: 'GET', path: `${contentUri.pathname}${contentUri.search}`, maxBytes: MAX_ATTACHMENT_BYTES });
  if (first.overSize) fail(`the attachment body is larger than ${MAX_ATTACHMENT_BYTES} bytes`);
  let download = first;
  if (first.status >= 300 && first.status < 400) {
    // Rules 11b to 11d: the content response redirects once. A redirect with
    // no `Location` header is a transport failure.
    if (first.headers.location === undefined) {
      fail('transport failure: the content response is a redirect with no Location header');
    }
    let target;
    try { target = new URL(first.headers.location, config.site); }
    catch { fail('transport failure: the redirect target is not a valid URL'); }
    // Rule 11c: the target must use HTTPS and its host must equal the media
    // host. A violation is a transport failure and starts no request.
    if (target.protocol !== 'https:') {
      fail(`transport failure: the redirect target must use the https scheme; it uses "${target.protocol.replace(/:$/, '')}"`);
    }
    if (target.host !== mediaHost) {
      fail(`transport failure: the redirect target host "${target.host}" differs from the media host "${mediaHost}"`);
    }
    // Rules 11b and 13: one credential-free request to the target.
    const second = await mediaRequest(target, MAX_ATTACHMENT_BYTES);
    if (second.overSize) fail(`the attachment body is larger than ${MAX_ATTACHMENT_BYTES} bytes`);
    // Rule 11d: a second redirect from the target is a transport failure.
    if (second.status >= 300 && second.status < 400) {
      fail(`transport failure: the redirect target returned a second redirect (status ${second.status})`);
    }
    // Rule 17a: a target response with a status other than 200 is a transport
    // failure.
    if (second.status !== 200) fail(`transport failure: the redirect target returned status ${second.status}`);
    download = second;
  } else {
    // Rule 17: the status cases apply to the site-origin response.
    if (first.status === 404) fail('the attachment is missing');
    if (first.status !== 200) fail(statusError(first.status, 'attachment'));
  }
  // Rules 11a and 18v: `content` is the attachment body as one JSON object.
  let content;
  try { content = JSON.parse(download.body.toString('utf8')); }
  catch { fail('the attachment body is not JSON'); }
  if (!content || typeof content !== 'object' || Array.isArray(content)) fail('the attachment body is not a JSON object');

  send({ ok: true, issueKey, attachmentName: chosen.filename, retrievedAt: new Date().toISOString(), content });
}

// Rules 3, 5, 14 to 16, and 19m to 19p: upload the snapshot as one multipart
// attachment with the name from the locator, after every same-name attachment
// on that ticket is deleted, and print one write result.
async function writeFlow(locator, stdin, config) {
  const { issueKey, attachmentName } = parseLocator(locator, { requireName: true });
  // Rule 5a: standard input that is not a JSON object is a failure result.
  let snapshot;
  try { snapshot = JSON.parse(stdin); }
  catch { fail('the standard input is not JSON'); }
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) fail('the standard input is not a JSON object');

  // Rule 16: delete every same-name attachment before the upload, with the
  // singular delete path.
  const attachments = await listAttachments(config, issueKey);
  for (const existing of attachments.filter(attachment => attachment?.filename === attachmentName)) {
    const deleted = await siteRequest(config, { method: 'DELETE', path: `/rest/api/2/attachment/${encodeURIComponent(String(existing.id))}` });
    if (deleted.status === 404) fail('the attachment is missing');
    if (deleted.status !== 200 && deleted.status !== 204) fail(statusError(deleted.status, 'attachment'));
  }

  // Rule 14: one multipart form part with the field name `file`, the
  // attachment name, and the snapshot media type.
  const boundary = `----pi-share-jira-broker-${randomBytes(12).toString('hex')}`;
  const payload = Buffer.from(stdin, 'utf8');
  const head = Buffer.from(
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="file"; filename="${attachmentName.replaceAll('"', '%22')}"\r\n` +
    `Content-Type: ${SNAPSHOT_MEDIA_TYPE}\r\n\r\n`,
    'utf8',
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  // Rule 15: the `X-Atlassian-Token: no-check` header on the upload request.
  const uploaded = await siteRequest(config, {
    method: 'POST',
    path: `/rest/api/2/issue/${encodeURIComponent(issueKey)}/attachments`,
    headers: {
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
      'X-Atlassian-Token': 'no-check',
    },
    body: Buffer.concat([head, payload, tail]),
  });
  if (uploaded.status === 404) fail(`the ticket ${issueKey} is missing`);
  if (uploaded.status !== 200 && uploaded.status !== 201) fail(statusError(uploaded.status, `ticket ${issueKey}`));

  send({ ok: true, issueKey, attachmentName });
}

// Rules 4, 4a, 5a, and 6: one argument, flow selection from standard input,
// and one result with exit status zero.
async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 1) {
    fail(`the broker takes exactly one argument, the locator; it received ${args.length}`);
  }
  const locator = args[0];
  // Rule 4a: an empty standard input names a read. Standard input that is not
  // empty names a write.
  const stdin = readFileSync(0, 'utf8');
  const config = loadConfig();
  const mediaHost = loadMediaHost(config);
  if (stdin === '') return readFlow(locator, config, mediaHost);
  return writeFlow(locator, stdin, config);
}

// Rule 6: also an unexpected failure prints one failure result and exits with
// status zero. The message carries no credential (rule 7).
main().catch(error => { fail(`the broker failed: ${String(error?.message || error)}`); });
