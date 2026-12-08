// Explicit allowlist: never forward raw provider payloads, signatures, system prompts,
// tool-result details, local session paths, or extension state (including owner keys).
// Rule 3: truncation appends the marker when it occurs.
export function truncate(value, limit = 24000) {
  const s = String(value ?? '');
  return s.length > limit ? s.slice(0, limit) + '\n[truncated by pi-share-history]' : s;
}
function printable(value) {
  try { return truncate(JSON.stringify(value, null, 2)); } catch { return '[unserializable]'; }
}
// Blank-line separated, empty parts dropped, capped once at the end.
function joined(parts) {
  return truncate(parts.filter(part => part !== '').join('\n\n'));
}
export function content(value) {
  if (typeof value === 'string') return truncate(value);
  if (!Array.isArray(value)) return '';
  return joined(value.flatMap(block => {
    // A tool call publishes as its own `tool` record, so it adds no message text.
    if (block.type === 'toolCall') return [];
    if (block.type === 'text') return [String(block.text ?? '')];
    if (block.type === 'image') return ['[image omitted]'];
    // Thinking publishes in its own field, so it adds no message text.
    if (block.type === 'thinking') return [];
    return [`[${block.type || 'unknown'} block omitted]`];
  }));
}
// Rule 10b: a thinking block publishes only its text. A signature never leaves the publisher.
function thinking(value) {
  if (!Array.isArray(value)) return '';
  return joined(value.flatMap(block => block.type === 'thinking' ? [String(block.thinking ?? block.text ?? '')] : []));
}
export function messageRecord(message) {
  if (!message || message.role === 'system') return null;
  const role = message.role;
  if (!['user', 'assistant', 'toolResult', 'bashExecution', 'custom', 'branchSummary', 'compactionSummary'].includes(role)) return null;
  const record = {
    id: role === 'toolResult' ? `result:${message.toolCallId}` : `message:${role}:${message.timestamp}`,
    kind: role, timestamp: message.timestamp, model: message.model,
    label: message.toolName || message.customType || role,
    text: role === 'bashExecution' ? truncate(`$ ${message.command}\n${message.output}`) : content(message.content ?? message.summary),
    error: Boolean(message.isError || message.errorMessage),
    errorMessage: message.errorMessage ? truncate(message.errorMessage) : undefined,
  };
  const reasoning = role === 'assistant' ? thinking(message.content) : '';
  if (reasoning) record.thinking = reasoning;
  return record;
}
export function toolRecord(event) {
  return {
    id: `tool:${event.toolCallId}`, kind: 'tool', timestamp: Date.now(), label: event.toolName,
    status: event.type === 'tool_execution_end' ? (event.isError ? 'error' : 'done') : 'running',
    // Arguments first, then the result, so the final upsert keeps both.
    text: joined([event.args ? printable(event.args) : '', content(event.result?.content ?? event.partialResult?.content)]),
    error: Boolean(event.isError), parent: event.parentToolCallId,
  };
}
