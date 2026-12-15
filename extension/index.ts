import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { statSync } from 'node:fs';
import { basename, dirname, isAbsolute, resolve } from 'node:path';
import { messageRecord, toolRecord, truncate } from './records.mjs';
import { SnapshotError, canonicalLocator } from './snapshot.mjs';
import { AdapterError, readSnapshot } from './adapters/https-source.mjs';
import { AdapterError as FileAdapterError, readSnapshot as readFileSnapshot } from './adapters/file-source.mjs';
import { AdapterError as JiraAdapterError, readSnapshot as readJiraSnapshot } from './adapters/jira-source.mjs';
import { savedSessionId, writeSnapshot } from './adapters/file-destination.mjs';
import { writeSnapshot as writeJiraSnapshot } from './adapters/jira-destination.mjs';

type Share = { id: string; ownerKey: string; url: string; server: string };
// Rule 37: the source selection that `/share continue` accepts.
type ContinueSource = { kind: 'share' | 'url' | 'file' | 'jira'; locator: string };
// Rule 30d: a non-share import marker names the source kind and the source URL.
type ImportMarker = { shareUrl: string; importedAt: string } | { sourceKind: string; sourceUrl: string; importedAt: string };
const STATE = 'pi-share-history-owner-v1';
const IMPORT = 'pi-share-history-import-v1';
const SHARE_ID = /^[A-Za-z0-9_-]{32}$/;
const IMPORT_RECORD_LIMIT = 2000;
const IDLE_TIMEOUT_MS = 60000;
const USAGE = 'Usage: continue [--from share|url|file|jira] <share id, viewer URL, HTTPS snapshot URL, local snapshot file, or Jira ticket URL>';
const SAVE_USAGE = 'Usage: save';
const PUSH_USAGE = 'Usage: push jira <ticket URL>';
const FILE_KIND = 'file';
const JIRA_KIND = 'jira';

// Rule 24: one bare share id, or the viewer URL under the service URL. A `#`
// fragment is dropped by URL parsing and one trailing slash is ignored.
export function shareIdFromArgument(argument: string, base: string): string {
  if (SHARE_ID.test(argument)) return argument;
  let viewer: URL;
  try { viewer = new URL(argument); } catch { throw new Error(USAGE); }
  const service = new URL(base);
  if (viewer.origin !== service.origin || viewer.username || viewer.password || viewer.search) throw new Error(USAGE);
  const prefix = service.pathname.replace(/\/+$/, '');
  const path = viewer.pathname.endsWith('/') ? viewer.pathname.slice(0, -1) : viewer.pathname;
  const head = `${prefix}/s/`;
  const id = path.startsWith(head) ? path.slice(head.length) : '';
  if (!SHARE_ID.test(id)) throw new Error(USAGE);
  return id;
}

// Rule 37, 37a, and 39k: an optional `--from <kind> <locator>`, or the bare share
// form. Rule 37c: an unknown kind is a usage error before any request.
export function continueSource(argument: string): ContinueSource {
  const text = String(argument ?? '').trim();
  const tokens = text.split(/\s+/).filter(Boolean);
  if (!tokens.length) throw new Error(USAGE);
  if (tokens[0] !== '--from') {
    // Rule 24a: the share form takes exactly one argument.
    if (tokens.length !== 1) throw new Error(USAGE);
    return { kind: 'share', locator: tokens[0] };
  }
  // Rule 39k: the `file` kind reads the locator as the remainder of the argument,
  // so a path may hold a space. Rule 39a: an empty locator is a usage error.
  if (tokens[1] === FILE_KIND) {
    const locator = (/^--from\s+file(?:\s+([\s\S]*))?$/.exec(text)?.[1] ?? '').trim();
    if (!locator) throw new Error(USAGE);
    return { kind: FILE_KIND, locator };
  }
  // Rule 43a: the `jira` kind reads the locator as the remainder of the argument.
  // Rule 43b: an empty locator is a usage error.
  if (tokens[1] === JIRA_KIND) {
    const locator = (/^--from\s+jira(?:\s+([\s\S]*))?$/.exec(text)?.[1] ?? '').trim();
    if (!locator) throw new Error(USAGE);
    return { kind: JIRA_KIND, locator };
  }
  // Rule 37a: exactly three tokens follow the `--from` form.
  if (tokens.length !== 3) throw new Error(USAGE);
  const kind = tokens[1];
  // Rule 37c: reject the unknown kind and send no request.
  if (kind !== 'share' && kind !== 'url') throw new Error(`Unknown source kind "${kind}". ${USAGE}`);
  return { kind, locator: tokens[2] };
}

// Rule 39d: the source root must be an absolute path to a directory.
function fileRoot(): string {
  const configured = process.env.PI_SHARE_FILE_ROOT;
  if (!configured) throw new Error('Set PI_SHARE_FILE_ROOT to the absolute directory that holds the snapshot files');
  if (!isAbsolute(configured)) throw new Error('PI_SHARE_FILE_ROOT must be an absolute path');
  let info;
  try { info = statSync(configured); }
  catch { throw new Error(`PI_SHARE_FILE_ROOT is not a readable directory: ${configured}`); }
  if (!info.isDirectory()) throw new Error(`PI_SHARE_FILE_ROOT is not a directory: ${configured}`);
  return resolve(configured);
}

const samePath = (a: string, b: string) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;

// Rules 39a and 39c: resolve the publisher path to the bare file name under the
// source root. A path outside the root, an empty path, and a home directory are
// usage errors before any read.
function fileNameOf(root: string, locator: string): string {
  if (!locator || locator.startsWith('~')) throw new Error(`A file locator must name one file under ${root}. ${USAGE}`);
  const resolved = resolve(root, locator);
  if (!samePath(dirname(resolved), root)) throw new Error(`The file locator must name a file directly under ${root}. ${USAGE}`);
  const name = basename(resolved);
  if (!name) throw new Error(USAGE);
  return name;
}

// Rule 37f: a rejected `url` locator is a usage error.
function urlLocator(locator: string): string {
  try { return canonicalLocator(locator); }
  catch (error: any) { throw new Error(`${error?.message || error}. ${USAGE}`); }
}

// Rule 43e: the configured Jira site must be an absolute HTTPS URL that holds
// no path, query string, fragment, or user info.
function jiraSite(): URL {
  const configured = process.env.PI_SHARE_JIRA_SITE;
  if (!configured) throw new Error('Set PI_SHARE_JIRA_SITE to the Jira site URL, for example https://jira.example.com');
  let site: URL;
  try { site = new URL(configured); } catch { throw new Error('PI_SHARE_JIRA_SITE must be an absolute HTTPS URL'); }
  if (site.protocol !== 'https:') throw new Error('PI_SHARE_JIRA_SITE must use the https scheme');
  if (site.username || site.password || site.search || site.hash) throw new Error('PI_SHARE_JIRA_SITE must hold no query string, fragment, or user info');
  if (site.pathname !== '/') throw new Error('PI_SHARE_JIRA_SITE must hold no path');
  return site;
}

// Rule 43f: the configured broker path must be an absolute path.
function jiraBroker(): string {
  const configured = process.env.PI_SHARE_JIRA_BROKER;
  if (!configured) throw new Error('Set PI_SHARE_JIRA_BROKER to the absolute path of the Jira broker executable');
  if (!isAbsolute(configured)) throw new Error('PI_SHARE_JIRA_BROKER must be an absolute path');
  return configured;
}

// Rules 43b and 43c: the locator is an HTTPS `<site origin>/browse/<issue key>`
// URL with an optional fragment that names the attachment. The fragment name is
// the exact text after the first `#` and is never percent-decoded. A rejected
// locator is a usage error, so the extension starts no broker.
function jiraTicket(locator: string, site: URL, usage: string = USAGE): { issueKey: string; attachmentName?: string } {
  const text = String(locator ?? '').trim();
  let ticket: URL;
  try { ticket = new URL(text); } catch { throw new Error(usage); }
  if (ticket.protocol !== 'https:' || ticket.username || ticket.password || ticket.search) throw new Error(usage);
  if (ticket.origin !== site.origin) throw new Error(`The Jira ticket URL must use the site origin ${site.origin}. ${usage}`);
  const issueKey = /^\/browse\/([A-Z][A-Z0-9]+-[0-9]+)$/.exec(ticket.pathname)?.[1];
  if (!issueKey) throw new Error(usage);
  let attachmentName: string | undefined;
  const hashAt = text.indexOf('#');
  if (hashAt !== -1) {
    attachmentName = text.slice(hashAt + 1);
    if (!attachmentName || attachmentName === '.' || attachmentName === '..' || attachmentName.includes('/') || attachmentName.includes('\\')) throw new Error(usage);
  }
  return { issueKey, attachmentName };
}

// Rules 45b and 45c: the push ticket URL follows rule 43b without a fragment,
// and rule 43c applies. A rejected locator is a usage error that starts no
// broker.
function pushTicket(locator: string, site: URL): { issueKey: string } {
  const text = String(locator ?? '').trim();
  if (text.includes('#')) throw new Error(PUSH_USAGE);
  const { issueKey } = jiraTicket(text, site, PUSH_USAGE);
  return { issueKey };
}

// Rules 31 and 33: only the record text and its role travel. Pi stores an
// assistant message with provider metadata, so the import uses placeholders.
function importedMessage(record: any, timestamp: number) {
  const content = [{ type: 'text', text: String(record.text ?? '') }];
  if (record.kind === 'user') return { role: 'user', content, timestamp };
  return {
    role: 'assistant', content, api: 'import', provider: 'pi-share-history', model: 'imported',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: 'stop', timestamp,
  };
}

// Rule 30d and 30f: the source of an imported session, read from its branch.
function importedSource(context: ExtensionContext): { shareUrl?: string; sourceUrl?: string } | undefined {
  for (const entry of context.sessionManager.getBranch() as any[]) {
    if (entry.type === 'custom' && entry.customType === IMPORT) {
      const data = entry.data ?? {};
      return { shareUrl: data.shareUrl, sourceUrl: data.sourceUrl };
    }
  }
  return undefined;
}

// Pi 1.5 added its own /share (Radius artifact or GitHub gist). It wins
// autocomplete and intercepts a bare /share before extension dispatch, so
// registering /share there only yields a startup warning and a name that means
// something else. Older Pi has no such command and /share must keep working.
export function piHasBuiltInShare(version?: string): boolean {
  const [major, minor] = String(version ?? '').split('.').map(Number);
  if (!Number.isFinite(major) || !Number.isFinite(minor)) return false;
  return major > 1 || (major === 1 && minor >= 5);
}

async function detectPiHasBuiltInShare(): Promise<boolean> {
  try {
    const { VERSION } = (await import('@earendil-works/pi-coding-agent')) as { VERSION?: string };
    return piHasBuiltInShare(VERSION);
  } catch {
    // Cannot tell: keep the historical name rather than losing it silently.
    return false;
  }
}

export default async function (pi: ExtensionAPI) {
  let share: Share | undefined;
  let ctx: ExtensionContext | undefined;
  let live = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let pending = new Map<string, any>();
  // Pi's tool_execution_end event carries no args, so keep the arguments from
  // start/update and merge them back for the final upsert.
  let toolArgs = new Map<string, any>();
  let sending: Promise<void> | undefined;
  let lastError = '';
  let draftsEnabled = false;
  let draftTimer: ReturnType<typeof setInterval> | undefined;
  let pendingDraft: { revision: number; text: string } | undefined;
  let draftRevision = 0;
  let draftText = '';
  let draftHeartbeat = 0;
  let submittedText: string | undefined;
  const server = () => {
    if (!process.env.PI_SHARE_URL) throw new Error('Set PI_SHARE_URL to your sharing service URL before starting Pi');
    const url = new URL(process.env.PI_SHARE_URL);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
      throw new Error('PI_SHARE_URL requires HTTPS (HTTP is permitted only on localhost)');
    }
    const path = url.pathname.replace(/\/+$/, '');
    if (url.search || url.hash || url.username || url.password || (path && !/^(\/[A-Za-z0-9_-]+)+$/.test(path))) throw new Error('PI_SHARE_URL must be an HTTPS URL with an optional simple path prefix, without credentials, query or fragment');
    return url.origin + path;
  };
  async function request(base: string, path: string, key: string, payload?: unknown, method = 'POST') {
    const response = await fetch(base + path, { method, redirect: 'error', signal: AbortSignal.timeout(5000), headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: payload === undefined ? undefined : JSON.stringify(payload) });
    if (!response.ok) throw new Error(`Sharing server returned ${response.status}: ${(await response.text()).slice(0, 200)}`);
    return response.json();
  }
  function status() {
    ctx?.ui.setStatus('pi-share-history', share ? `share: ${lastError ? 'sync error' : pending.size ? `${pending.size} pending` : live ? 'live' : 'saved'}${draftsEnabled ? ' · DRAFTS PUBLIC' : ''}` : undefined);
  }
  function setDraft(text: string, force = false) {
    text = text.slice(0, 24000);
    if (!force && text === draftText) return;
    draftText = text;
    draftHeartbeat = Date.now();
    draftRevision = Math.max(draftRevision + 1, Date.now());
    pendingDraft = { revision: draftRevision, text };
  }
  function disableDrafts() {
    const wasEnabled = draftsEnabled;
    draftsEnabled = false;
    if (draftTimer) clearInterval(draftTimer);
    draftTimer = undefined;
    submittedText = undefined;
    if (wasEnabled || draftText || pendingDraft) setDraft('', true);
    status();
  }
  function pollDraft() {
    if (!live || !draftsEnabled || ctx?.mode !== 'tui') return;
    const text = ctx.ui.getEditorText();
    // Never republish an editor buffer that has just been submitted but not
    // cleared yet. Also keep slash/shell command drafts out of the preview.
    if (submittedText !== undefined && text !== submittedText) submittedText = undefined;
    const preview = text === submittedText || /^[/!]/.test(text.trimStart()) ? '' : text;
    setDraft(preview, Boolean(preview) && Date.now() - draftHeartbeat >= 2000);
    if (pendingDraft) void flush().catch(() => {});
  }
  function clearSubmittedDraft(text?: string) {
    if (!draftsEnabled) return;
    submittedText = text ?? ctx?.ui.getEditorText();
    setDraft('', true);
  }
  async function readShare(base: string, id: string) {
    // Rule 26: the share read carries no credentials.
    let response: Response;
    try { response = await fetch(`${base}/api/shares/${id}`, { redirect: 'error', signal: AbortSignal.timeout(5000) }); }
    catch (error: any) { throw new Error(`Could not reach the sharing service: ${error.message || error}`); }
    if (response.status === 404) throw new Error(`Share ${id} is missing or revoked`);
    if (!response.ok) throw new Error(`Sharing service returned ${response.status}: ${(await response.text()).slice(0, 200)}`);
    return response.json();
  }
  async function waitForIdle(context: ExtensionCommandContext) {
    if (typeof context.waitForIdle !== 'function') throw new Error('This Pi version cannot wait for the agent to become idle');
    let timer: any;
    const timedOut = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`The agent is still busy after ${IDLE_TIMEOUT_MS / 1000} seconds; nothing was imported`)), IDLE_TIMEOUT_MS);
      timer?.unref?.();
    });
    try { await Promise.race([context.waitForIdle(), timedOut]); } finally { clearTimeout(timer); }
  }
  // Rule 30d, 31, 32, 33, and 37j to 37l: build the imported session. A share
  // marker names the share URL, and a non-share marker names the source kind and
  // the source URL. Every other imported entry copies only the record text.
  async function replaceWithImport(context: ExtensionCommandContext, plan: {
    sourceUrl: string; marker: ImportMarker; customType: string; records: any[];
  }) {
    // Rule 29a: report a missing capability before the session is disturbed.
    if (typeof context.newSession !== 'function') throw new Error('This Pi version cannot start a new session; nothing was imported');
    if (!await context.ui.confirm('Continue a local session from this source?', `The new Pi session holds only the public text of ${plan.sourceUrl}. It replaces this session, which stays in your local history. Nothing is published and no model turn starts.`)) return;
    // Rule 25a: wait for an idle agent, but do not wait when it is already idle.
    if (!context.isIdle?.()) await waitForIdle(context);
    // Rule 25b: send what is queued before the session goes away, then stop it.
    try { await flush(); }
    catch { pending.clear(); pendingDraft = undefined; context.ui.notify('The final sync failed. The service stores only acknowledged uploads.', 'warning'); }
    if (share) {
      try { await stop(); }
      catch { context.ui.notify('Could not stop the current share. The service stores only acknowledged uploads.', 'warning'); }
    }
    // Rules 31 and 33: Pi derives a message id from the role and the message
    // timestamp, so same-role records need distinct, ordered timestamps. The
    // record timestamp is not copied, because rules 31 and 33 forbid that.
    const firstTimestamp = Date.now();
    let count = 0;
    const result = await context.newSession({
      setup: async (sessionManager: any) => {
        // Rule 30 and 30d: the marker is the first branch entry.
        sessionManager.appendCustomEntry(IMPORT, plan.marker);
        for (let index = 0; index < plan.records.length; index++) {
          const record = plan.records[index];
          const timestamp = firstTimestamp + index + 1;
          // Rules 32, 32a, 32b, and 37k: any other kind becomes a text-only custom message.
          if (record.kind === 'user' || record.kind === 'assistant') sessionManager.appendMessage(importedMessage(record, timestamp));
          else sessionManager.appendCustomMessageEntry(plan.customType, String(record.text), true);
          count++;
        }
      },
      withSession: async (replacement: ExtensionContext) => {
        replacement.ui.notify(`Imported ${count} entries from ${plan.sourceUrl}. This session does not publish; run /pishare start to share it.`, 'info');
      },
    });
    if (result?.cancelled) context.ui.notify('A Pi extension cancelled the new session; nothing was imported', 'error');
  }
  // Rule 25, 27b, and 28: a source fails whole, so a partial import never looks complete.
  function importableRecords(records: any[], label: string) {
    if (records.length > IMPORT_RECORD_LIMIT) throw new Error(`The ${label} holds ${records.length} records; /pishare continue imports at most ${IMPORT_RECORD_LIMIT}`);
    const imported = records.filter((record: any) => String(record?.text ?? '').trim());
    if (!imported.length) throw new Error(`The ${label} holds no text to import`);
    return imported;
  }
  // Rules 39, 39c, 39e, and 39f: read one snapshot file, then apply the record
  // checks. Rule 39b: this kind needs no PI_SHARE_URL. The adapter keeps the
  // source fields, so a saved snapshot keeps its origin.
  async function continueFromFile(locator: string, context: ExtensionCommandContext) {
    const root = fileRoot();
    const name = fileNameOf(root, locator);
    let snapshot: any;
    try { snapshot = await readFileSnapshot(name, { root }); }
    catch (error: any) {
      if (error instanceof FileAdapterError || error instanceof SnapshotError) throw new Error(error.message);
      throw error;
    }
    // Rule 39: the `file` kind needs the canonical share URL, so a share snapshot is an error.
    if (snapshot.source.kind === 'share') throw new Error(`The snapshot source kind is "share"; /pishare continue --from file accepts a saved snapshot that is not a share`);
    const imported = importableRecords(snapshot.records, 'snapshot');
    const importedAt = new Date().toISOString();
    return replaceWithImport(context, {
      sourceUrl: snapshot.source.locator,
      marker: { sourceKind: snapshot.source.kind, sourceUrl: snapshot.source.locator, importedAt },
      customType: snapshot.source.locator,
      records: imported,
    });
  }
  async function continueFromShare(locator: string, context: ExtensionCommandContext) {
    const base = server();
    if (!locator || /\s/.test(locator)) throw new Error(USAGE);
    const id = shareIdFromArgument(locator, base);
    if (share?.id === id) throw new Error('This session already publishes that share; /pishare continue needs another share');
    const read = await readShare(base, id);
    const imported = importableRecords(Array.isArray(read?.records) ? read.records : [], 'share');
    const shareUrl = `${base}/s/${id}`;
    const importedAt = new Date().toISOString();
    return replaceWithImport(context, { sourceUrl: shareUrl, marker: { shareUrl, importedAt }, customType: shareUrl, records: imported });
  }
  // Rule 37e to 37i: read one snapshot with the `https` source adapter, then apply
  // the same record checks as the share form. Rule 37f: this kind needs no PI_SHARE_URL.
  async function continueFromUrl(locator: string, context: ExtensionCommandContext) {
    const url = urlLocator(locator);
    let snapshot: any;
    try { snapshot = await readSnapshot(url); }
    catch (error: any) {
      if (error instanceof AdapterError || error instanceof SnapshotError) throw new Error(error.message);
      throw error;
    }
    const imported = importableRecords(snapshot.records, 'snapshot');
    const importedAt = new Date().toISOString();
    return replaceWithImport(context, {
      sourceUrl: snapshot.source.locator,
      marker: { sourceKind: snapshot.source.kind, sourceUrl: snapshot.source.locator, importedAt },
      customType: snapshot.source.locator,
      records: imported,
    });
  }
  // Rules 41f and 41m: build the records with the record allowlist builders, in
  // branch order. The save reads the branch at the command time and touches no
  // live publish state, so it uses its own map instead of `pending`.
  function savedRecords(context: ExtensionContext) {
    const out = new Map<string, any>();
    const branch = context.sessionManager.getBranch() as any[];
    const results = new Map<string, any>();
    for (const entry of branch) {
      if (entry.type === 'message' && entry.message?.role === 'toolResult') results.set(entry.message.toolCallId, entry.message);
    }
    for (const entry of branch) {
      if (entry.type === 'message') {
        const message = entry.message;
        const record = messageRecord(message);
        if (record) out.set(record.id, record);
        if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue;
        for (const block of message.content) {
          if (block.type !== 'toolCall') continue;
          const result = results.get(block.id);
          const tool = toolRecord({
            type: result ? 'tool_execution_end' : 'tool_execution_start',
            toolCallId: block.id, toolName: block.name, args: block.arguments,
            result: result ? { content: result.content } : undefined, isError: Boolean(result?.isError),
          });
          out.set(tool.id, tool);
        }
      } else if (entry.type === 'compaction' || entry.type === 'branch_summary') {
        // Rule 41f with record-format rule 3: the marker is appended when truncation occurs.
        out.set(`entry:${entry.id}`, { id: `entry:${entry.id}`, kind: entry.type, timestamp: Date.parse(entry.timestamp), text: truncate(entry.summary), label: entry.type });
      }
    }
    return [...out.values()];
  }
  // Rules 41d to 41m and 45f: build one snapshot from the current branch at
  // command time. The source fields come from the caller: the save leaves them
  // empty for its adapter to fill, and the push names the ticket attachment.
  // Rule 41e: the title is the working directory base name, a dash, and a
  // timestamp. Rule 41g: `created` and `updated` come from the records, and
  // equal `retrievedAt` when the branch holds no records. Rule 41m: the rule 1
  // fields and the rule 7a limits, with `records` in branch order.
  function branchSnapshot(context: ExtensionContext, source: { kind: string; locator: string }, sessionId: string) {
    const records = savedRecords(context);
    const retrievedAt = new Date().toISOString();
    const stamps = records.map((record: any) => record.timestamp).filter((value: any) => Number.isFinite(value));
    return {
      version: 1,
      session: { id: sessionId, title: `${basename(String(context.cwd)).slice(0, 160)} — ${retrievedAt}` },
      source: { ...source, retrievedAt },
      created: stamps.length ? new Date(Math.min(...stamps)).toISOString() : retrievedAt,
      updated: stamps.length ? new Date(Math.max(...stamps)).toISOString() : retrievedAt,
      records,
      limits: { maxRecords: 10000, maxRecordBytes: 131072, maxBytes: 20971520 },
    };
  }
  // Rules 41 to 41n: `/share save` writes the current branch as one snapshot
  // file under the source root. It publishes nothing, creates no share, and
  // writes no owner entry. Rule 41k: it needs no service URL and no upload key.
  async function saveSnapshot(action: string, context: ExtensionCommandContext) {
    // Rule 41a: the command takes no argument.
    if (action !== 'save') throw new Error(SAVE_USAGE);
    // Rule 41b: the source root must be an absolute directory.
    const root = fileRoot();
    const sessionId = (context.sessionManager as any).getSessionId?.();
    if (!sessionId) throw new Error('This Pi version cannot supply the Pi session id; nothing was saved');
    const snapshot = branchSnapshot(context, { kind: FILE_KIND, locator: '' }, '');
    let result;
    try { result = await writeSnapshot(snapshot, { root, sessionId }); }
    catch (error: any) {
      if (error instanceof FileAdapterError || error instanceof SnapshotError) throw new Error(error.message);
      throw error;
    }
    // Rule 41j: the report names the file and the import command. Rule 41n: a
    // count over 2,000 names the import limit of rule 39f.
    const limitNote = snapshot.records.length > IMPORT_RECORD_LIMIT
      ? ` The file holds ${snapshot.records.length} records; /pishare continue imports at most ${IMPORT_RECORD_LIMIT}.`
      : '';
    context.ui.notify(`Saved ${result.locator} under the snapshot root. Import it with /pishare continue --from file ${result.locator}.${limitNote}`, 'info');
  }
  // Rules 43 to 43l: read one snapshot through the `jira` source adapter, then
  // apply the same record checks as the url kind. Rules 43d and 44d: this kind
  // needs no PI_SHARE_URL and sends no request to the service.
  async function continueFromJira(locator: string, context: ExtensionCommandContext) {
    const site = jiraSite();
    const broker = jiraBroker();
    const { issueKey, attachmentName } = jiraTicket(locator, site);
    // Rule 43g: the adapter locator holds the issue key and the fragment name.
    const adapterLocator = attachmentName ? `${issueKey}/${attachmentName}` : issueKey;
    let snapshot: any;
    try { snapshot = await readJiraSnapshot(adapterLocator, { broker, siteOrigin: site.origin }); }
    catch (error: any) {
      if (error instanceof JiraAdapterError || error instanceof SnapshotError) throw new Error(error.message);
      throw error;
    }
    const imported = importableRecords(snapshot.records, 'snapshot');
    const importedAt = new Date().toISOString();
    return replaceWithImport(context, {
      sourceUrl: snapshot.source.locator,
      marker: { sourceKind: snapshot.source.kind, sourceUrl: snapshot.source.locator, importedAt },
      customType: snapshot.source.locator,
      records: imported,
    });
  }
  // Rule 37: select the source adapter from the kind token before any read.
  async function continueFrom(argument: string, context: ExtensionCommandContext) {
    const source = continueSource(argument);
    if (source.kind === 'share') return continueFromShare(source.locator, context);
    if (source.kind === 'file') return continueFromFile(source.locator, context);
    if (source.kind === 'jira') return continueFromJira(source.locator, context);
    return continueFromUrl(source.locator, context);
  }
  // Rules 45 to 45l: `/share push` attaches the current branch to a Jira ticket
  // as one snapshot attachment through the `jira` destination adapter. It
  // publishes nothing, starts no live updates, creates no share, and writes no
  // owner entry. Rule 45d: it needs no service URL and no upload key. Rule 45l:
  // it changes no local session entry.
  async function pushSnapshot(action: string, context: ExtensionCommandContext) {
    // Rules 45a and 45b: `push <kind> <ticket URL>`. The kind is a separate
    // token and the ticket URL is the remainder of the argument. An unknown
    // kind, a missing kind token, or a missing ticket URL is a usage error
    // that starts no broker.
    const argument = action.slice('push'.length).trim();
    const spaceAt = argument.search(/\s/);
    const kind = spaceAt === -1 ? argument : argument.slice(0, spaceAt);
    const ticketUrl = spaceAt === -1 ? '' : argument.slice(spaceAt + 1).trim();
    if (kind !== JIRA_KIND || !ticketUrl) throw new Error(PUSH_USAGE);
    // Rule 45d with rules 43e and 43f: the site and the broker configuration.
    const site = jiraSite();
    const broker = jiraBroker();
    // Rule 45c: the ticket URL follows rule 43b without a fragment, and rule
    // 43c applies.
    const { issueKey } = pushTicket(ticketUrl, site);
    // Rules 41d and 45g: the attachment name comes from the local session
    // identity, so one session pushes under one name.
    const sessionId = (context.sessionManager as any).getSessionId?.();
    if (!sessionId) throw new Error('This Pi version cannot supply the Pi session id; nothing was pushed');
    const id = savedSessionId(sessionId);
    const attachmentName = `${id}.snapshot.v1.json`;
    // Rule 45e: the confirmation names the issue key and the attachment name.
    // A decline starts no broker.
    if (!await context.ui.confirm(`Attach a session snapshot to ${issueKey}?`, `The current branch is attached to ticket ${issueKey} as ${attachmentName}. Anyone who can read the ticket can read the branch. Nothing is published to the sharing service and the local session is unchanged.`)) return;
    // Rules 45f and 45g: build the snapshot like the save, with the jira source
    // and the rule 4h locator.
    const locator = `${issueKey}/${attachmentName}`;
    const snapshot = branchSnapshot(context, { kind: JIRA_KIND, locator }, id);
    // Rules 45h and 45j: the adapter validates the snapshot against the rule 6
    // and rule 8 limits before it starts the broker, and writes it as one
    // attachment. An adapter error becomes an error.
    try { await writeJiraSnapshot(locator, snapshot, { broker }); }
    catch (error: any) {
      if (error instanceof JiraAdapterError || error instanceof SnapshotError) throw new Error(error.message);
      throw error;
    }
    // Rule 45k: the report names the issue key, the attachment name, and the
    // `continue` command for the ticket. Rule 45i: a count over 2,000 names the
    // import limit of rule 43h.
    const limitNote = snapshot.records.length > IMPORT_RECORD_LIMIT
      ? ` The attachment holds ${snapshot.records.length} records; /pishare continue imports at most ${IMPORT_RECORD_LIMIT}.`
      : '';
    context.ui.notify(`Pushed ${attachmentName} to ${issueKey}. Import it with /pishare continue --from jira ${site.origin}/browse/${issueKey}#${attachmentName}.${limitNote}`, 'info');
  }
  function put(record: any) { if (record) { pending.set(record.id, record); status(); } }
  function capture(context: ExtensionContext) {
    const branch = context.sessionManager.getBranch();
    // Tool calls live in assistant blocks, and the result lives in a later
    // toolResult message, so pair them first. Ids then match the live tool
    // events, and a history upload and a live session upsert the same record.
    const results = new Map<string, any>();
    for (const entry of branch) {
      if (entry.type === 'message' && entry.message?.role === 'toolResult') results.set(entry.message.toolCallId, entry.message);
    }
    for (const entry of branch) {
      if (entry.type === 'message') {
        const message = entry.message;
        put(messageRecord(message));
        if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue;
        for (const block of message.content) {
          if (block.type !== 'toolCall') continue;
          const result = results.get(block.id);
          // A call with no result yet stays running, and its arguments seed the map so the
          // later end event upserts the same body instead of dropping them.
          if (!result) toolArgs.set(block.id, block.arguments);
          put(toolRecord({
            type: result ? 'tool_execution_end' : 'tool_execution_start',
            toolCallId: block.id, toolName: block.name, args: block.arguments,
            result: result ? { content: result.content } : undefined, isError: Boolean(result?.isError),
          }));
        }
      } else if (entry.type === 'compaction' || entry.type === 'branch_summary') {
        // Rule 3a with record-format rule 3: the live branch capture truncates
        // summaries with the marker, like the save path.
        put({ id: `entry:${entry.id}`, kind: entry.type, timestamp: Date.parse(entry.timestamp), text: truncate(entry.summary), label: entry.type });
      }
    }
  }
  function flush(): Promise<void> {
    if (sending) return sending;
    if (!share) return Promise.resolve();
    const current = share;
    sending = (async () => {
      // Bounded batches. Upserts make retrying a lost acknowledgement safe.
      do {
        const batch: any[] = []; let bytes = 0;
        for (const record of pending.values()) {
          const size = Buffer.byteLength(JSON.stringify(record));
          if (batch.length && (bytes + size > 800000 || batch.length >= 100)) break;
          bytes += size; batch.push(record);
        }
        const draft = pendingDraft;
        if (!batch.length && draft && live) {
          await request(current.server, `/api/shares/${current.id}/draft`, current.ownerKey, draft);
        } else {
          await request(current.server, `/api/shares/${current.id}/records`, current.ownerKey, { records: batch, live, draft });
        }
        for (const record of batch) if (pending.get(record.id) === record) pending.delete(record.id);
        if (pendingDraft === draft) pendingDraft = undefined;
        lastError = '';
      } while (pending.size || pendingDraft);
    })().catch(error => {
      lastError = String(error.message || error);
      throw error;
    }).finally(() => { sending = undefined; status(); });
    return sending;
  }
  function startTimer() {
    if (!timer) timer = setInterval(() => { void flush().catch(() => {}); }, 1500);
    timer?.unref();
  }
  async function stop() {
    disableDrafts();
    live = false;
    if (timer) clearInterval(timer);
    timer = undefined;
    // Rules 4 and 19: a failed flush must not skip telling the service that the
    // share is no longer live. Keep the first failure for the caller.
    let failed: unknown;
    try { await flush(); } catch (error) { failed = error; }
    if (share) {
      try { await request(share.server, `/api/shares/${share.id}/stop`, share.ownerKey); }
      catch (error) { failed ??= error; }
    }
    status();
    if (failed) throw failed;
  }
  pi.on('session_start', (_event, context) => {
    disableDrafts(); pendingDraft = undefined; draftText = '';
    ctx = context; share = undefined; pending = new Map(); toolArgs = new Map(); live = false;
    for (const entry of context.sessionManager.getBranch()) {
      if (entry.type === 'custom' && entry.customType === STATE) share = entry.data as Share | undefined;
    }
    // Explicit configuration can move a saved share to another path on the
    // same origin, but must never redirect owner credentials to another host.
    if (share && process.env.PI_SHARE_URL) {
      const destination = server();
      if (share.server !== destination && new URL(share.server).origin === new URL(destination).origin) {
        share = { ...share, server: destination, url: `${destination}/s/${share.id}` };
        pi.appendEntry(STATE, share);
      }
    }
    status(); // Resume never automatically starts publishing.
  });
  pi.on('input', event => {
    if (live && event.source === 'interactive') clearSubmittedDraft(event.text);
  });
  pi.on('message_start', (event) => {
    if (live) {
      if (event.message.role === 'user' && draftText && messageRecord(event.message)?.text === draftText) clearSubmittedDraft();
      put(messageRecord(event.message));
    }
  });
  pi.on('message_update', (event) => { if (live) put(messageRecord(event.message)); });
  pi.on('message_end', (event) => { if (live) put(messageRecord(event.message)); });
  for (const name of ['tool_execution_start', 'tool_execution_update'] as const) {
    pi.on(name, event => {
      if (!live) return;
      if (event.args !== undefined) toolArgs.set(event.toolCallId, event.args);
      put(toolRecord(event));
    });
  }
  pi.on('tool_execution_end', event => {
    if (!live) return;
    // ToolExecutionEndEvent has no `args` field; reuse the ones from start/update.
    const args = (event as { args?: any }).args ?? toolArgs.get(event.toolCallId);
    toolArgs.delete(event.toolCallId);
    put(toolRecord({ ...event, args }));
  });
  pi.on('session_tree', (_event, context) => {
    if (live) {
      put({ id: `branch:${Date.now()}`, kind: 'notice', timestamp: Date.now(), text: 'Publisher navigated to another branch. Previously shared history remains visible.', label: 'Branch change' });
      capture(context);
    }
  });
  pi.on('agent_settled', (_event, context) => { if (live) capture(context); });
  pi.on('session_shutdown', async () => {
    try { await stop(); }
    catch { ctx?.ui.notify('Share final sync failed. The server retains only acknowledged uploads; resume this session and run /pishare upload to retry history.', 'warning'); }
    ctx?.ui.setStatus('pi-share-history', undefined);
  });
  // Pi 1.5 reserves /share for its own command, so this extension answers to
  // /pishare there and to /share on older versions; both take the same actions.
  const shareCommand = {
    description: 'Share current session: start | upload | stop | status | revoke | delete | drafts on|off | save | push jira <ticket URL> | continue [--from share|url|file|jira] <locator>',
    handler: async (args, context) => {
      ctx = context;
      const action = args.trim() || 'status';
      try {
        if (action === 'continue' || action.startsWith('continue ')) return await continueFrom(action.slice('continue'.length).trim(), context);
        // Rule 20c: the save command is bound to the `file` destination adapter
        // and its input holds no destination kind.
        if (action === 'save' || action.startsWith('save ')) return await saveSnapshot(action, context);
        // Rule 20d: the push command takes a destination kind token.
        if (action === 'push' || action.startsWith('push ')) return await pushSnapshot(action, context);
        if (action === 'drafts on' || action === 'drafts off') {
          if (action === 'drafts off') {
            disableDrafts(); await flush();
            context.ui.notify('Draft sharing disabled; any submitted history remains public.', 'info'); return;
          }
          if (!live || !share) throw new Error('Run /pishare start before enabling draft sharing');
          if (context.mode !== 'tui') throw new Error('Draft sharing is only available in Pi interactive terminal mode');
          if (!await context.ui.confirm('Share what you type before sending?', 'Anyone viewing this public share can read your unsent text, including text you later delete. Draft previews are temporary, but viewers can copy them.')) return;
          draftsEnabled = true; submittedText = undefined;
          if (!draftTimer) draftTimer = setInterval(pollDraft, 400);
          draftTimer.unref(); status();
          context.ui.notify('Draft sharing ON — unsent text is PUBLIC. Use /pishare drafts off to disable.', 'warning');
          return;
        }
        if (action === 'status') {
          // Rules 30a and 30f: an imported session names its source, and its own
          // viewer URL after a later publish.
          const source = importedSource(context);
          const lines: string[] = [];
          if (source?.shareUrl) lines.push(`Source share: ${source.shareUrl}`);
          else if (source?.sourceUrl) lines.push(`Source: ${source.sourceUrl}`);
          lines.push(share ? `${share.url}\n${live ? 'Live sharing enabled' : 'Live sharing stopped'}; draft sharing ${draftsEnabled ? 'ON — PUBLIC' : 'off'}; ${pending.size} pending updates${lastError ? `\n${lastError}` : ''}` : 'Not shared. Use /pishare start or /pishare upload.');
          return context.ui.notify(lines.join('\n'), 'info');
        }
        if (action === 'stop') { await stop(); context.ui.notify('Live updates stopped; the saved transcript is still public.', 'info'); return; }
        if (action === 'revoke' || action === 'delete') {
          if (!share) throw new Error('No share for this session');
          if (!await context.ui.confirm(`${action} shared transcript?`, 'This affects the hosted copy, not your local Pi history.')) return;
          disableDrafts();
          live = false; if (timer) clearInterval(timer); timer = undefined;
          if (sending) await sending.catch(() => {});
          await request(share.server, `/api/shares/${share.id}${action === 'revoke' ? '/revoke' : ''}`, share.ownerKey, undefined, action === 'delete' ? 'DELETE' : 'POST');
          pending.clear(); pendingDraft = undefined;
          if (action === 'delete') { share = undefined; pi.appendEntry(STATE, null); }
          status(); context.ui.notify(`Share ${action === 'delete' ? 'deleted' : 'revoked; use /pishare delete to remove stored data'}.`, 'info'); return;
        }
        if (action !== 'start' && action !== 'upload') throw new Error('Usage: start|upload|stop|status|revoke|delete|drafts on|off|save|push jira <ticket URL>|continue [--from share|url|file|jira] <locator>');
        if (!await context.ui.confirm('Publish current session publicly?', 'The current branch, prompts, model thinking, source code and tool output will be readable by anyone on the internet. There is no automatic secret redaction. System prompts, thinking signatures, images and internal metadata are omitted. Previously published history is retained.')) return;
        if (!share) {
          const key = process.env.PI_SHARE_KEY;
          if (!key) throw new Error('Set PI_SHARE_KEY to the team upload key before starting Pi');
          const base = server();
          const result = await request(base, '/api/shares', key, { title: `${basename(context.cwd)} — ${new Date().toISOString()}` });
          share = { id: result.id, ownerKey: result.ownerKey, url: result.url, server: base };
          pi.appendEntry(STATE, share);
        }
        if (action === 'upload') disableDrafts();
        live = action === 'start'; capture(context);
        // Start retries before the first request so transient failures do not strand live shares.
        if (live) startTimer();
        if (!live && timer) { clearInterval(timer); timer = undefined; }
        await flush();
        if (!live) await request(share.server, `/api/shares/${share.id}/stop`, share.ownerKey);
        context.ui.notify(`${live ? 'Live share' : 'Saved transcript'}: ${share.url}`, 'info');
      } catch (error: any) { context.ui.notify(error.message || String(error), 'error'); }
    },
  };
  pi.registerCommand('pishare', shareCommand);
  if (!await detectPiHasBuiltInShare()) pi.registerCommand('share', shareCommand);
}
