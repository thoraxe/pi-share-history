import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { basename } from 'node:path';
import { messageRecord, toolRecord } from './records.mjs';

type Share = { id: string; ownerKey: string; url: string; server: string };
const STATE = 'pi-share-history-owner-v1';
const IMPORT = 'pi-share-history-import-v1';
const SHARE_ID = /^[A-Za-z0-9_-]{32}$/;
const IMPORT_RECORD_LIMIT = 2000;
const IDLE_TIMEOUT_MS = 60000;
const USAGE = 'Usage: continue <share id or viewer URL>';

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

// Rule 30a: the source share of an imported session, read from its branch.
function importedFrom(context: ExtensionContext): string | undefined {
  for (const entry of context.sessionManager.getBranch() as any[]) {
    if (entry.type === 'custom' && entry.customType === IMPORT) return entry.data?.shareUrl;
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
  async function continueFromShare(argument: string, context: ExtensionCommandContext) {
    const base = server();
    if (!argument || /\s/.test(argument)) throw new Error(USAGE);
    const id = shareIdFromArgument(argument, base);
    if (share?.id === id) throw new Error('This session already publishes that share; /pishare continue needs another share');
    const read = await readShare(base, id);
    const records = Array.isArray(read?.records) ? read.records : [];
    // Rule 28: a share fails whole, so a partial import never looks complete.
    if (records.length > IMPORT_RECORD_LIMIT) throw new Error(`The share holds ${records.length} records; /pishare continue imports at most ${IMPORT_RECORD_LIMIT}`);
    // Rule 27b: a record counts when its text holds a non-whitespace character.
    const imported = records.filter((record: any) => String(record?.text ?? '').trim());
    if (!imported.length) throw new Error('The share holds no text to import');
    const shareUrl = `${base}/s/${id}`;
    // Rule 29a: report a missing capability before the session is disturbed.
    if (typeof context.newSession !== 'function') throw new Error('This Pi version cannot start a new session; nothing was imported');
    if (!await context.ui.confirm('Continue a local session from this share?', `The new Pi session holds only the public text of ${shareUrl}. It replaces this session, which stays in your local history. Nothing is published and no model turn starts.`)) return;
    if (!context.isIdle?.()) await waitForIdle(context);
    // Rule 25b: send what is queued before the session goes away, then stop it.
    try { await flush(); }
    catch { pending.clear(); pendingDraft = undefined; context.ui.notify('The final sync failed. The service stores only acknowledged uploads.', 'warning'); }
    if (share) {
      try { await stop(); }
      catch { context.ui.notify('Could not stop the current share. The service stores only acknowledged uploads.', 'warning'); }
    }
    const importedAt = new Date().toISOString();
    // Rules 31 and 33: Pi derives a message id from the role and the message
    // timestamp, so same-role records need distinct, ordered timestamps. The
    // record timestamp is not copied, because rules 31 and 33 forbid that.
    const firstTimestamp = Date.now();
    let count = 0;
    const result = await context.newSession({
      setup: async (sessionManager: any) => {
        // Rule 30: the marker is the first branch entry and names the source share.
        sessionManager.appendCustomEntry(IMPORT, { shareUrl, importedAt });
        for (let index = 0; index < imported.length; index++) {
          const record = imported[index];
          const timestamp = firstTimestamp + index + 1;
          // Rules 32 and 32a: any other kind becomes a text-only custom message.
          if (record.kind === 'user' || record.kind === 'assistant') sessionManager.appendMessage(importedMessage(record, timestamp));
          else sessionManager.appendCustomMessageEntry(shareUrl, String(record.text), true);
          count++;
        }
      },
      withSession: async (replacement: ExtensionContext) => {
        replacement.ui.notify(`Imported ${count} entries from ${shareUrl}. This session does not publish; run /pishare start to share it.`, 'info');
      },
    });
    if (result?.cancelled) context.ui.notify('A Pi extension cancelled the new session; nothing was imported', 'error');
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
        put({ id: `entry:${entry.id}`, kind: entry.type, timestamp: Date.parse(entry.timestamp), text: entry.summary.slice(0, 24000), label: entry.type });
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
    description: 'Share current session: start | upload | stop | status | revoke | delete | drafts on|off | continue <share>',
    handler: async (args, context) => {
      ctx = context;
      const action = args.trim() || 'status';
      try {
        if (action === 'continue' || action.startsWith('continue ')) return await continueFromShare(action.slice('continue'.length).trim(), context);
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
          // Rule 30a: an imported session names its source share, and its own
          // viewer URL after a later publish.
          const source = importedFrom(context);
          const lines: string[] = [];
          if (source) lines.push(`Source share: ${source}`);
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
        if (action !== 'start' && action !== 'upload') throw new Error('Usage: start|upload|stop|status|revoke|delete|drafts on|off|continue <share>');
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
