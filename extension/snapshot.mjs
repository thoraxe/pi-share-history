// Snapshot `v1` for the extension. A source adapter returns one validated
// snapshot. A destination adapter validates the snapshot it accepts. The rules
// are in `.ai/spec/what/snapshot-contract.md`.

export const SNAPSHOT_VERSION = 1;
export const SNAPSHOT_MEDIA_TYPE = 'application/vnd.pi-share.snapshot.v1+json';
// Rule 8: 21 MiB total and 128 KiB per record. A destination adapter adds the
// 20 MiB record-body budget.
export const MAX_SNAPSHOT_BYTES = 21 * 1024 * 1024;
export const MAX_RECORD_BYTES = 128 * 1024;
// Rule 6 and 7a: the reader applies its own limits and never the `limits` values.
export const MAX_RECORDS = 10000;
// Rule 2 of `record-format.md`: the record allowlist. Rule 16a: a reader rejects
// a record field outside this list and names the field.
export const RECORD_FIELDS = ['id', 'kind', 'timestamp', 'model', 'label', 'text', 'thinking', 'error', 'errorMessage', 'status', 'parent'];

// One rejected snapshot. Rules 11, 12, 12a, 14, and 16a require an error that
// names the received version or the offending field.
export class SnapshotError extends Error {
  constructor(message) { super(message); this.name = 'SnapshotError'; }
}

const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

// A remote value, clamped and stripped of control characters, so a hostile
// origin cannot add lines or unbounded text to an error message.
export function printable(value, limit = 200) {
  const text = String(value ?? '').replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ');
  return text.length > limit ? text.slice(0, limit) + '…' : text;
}

// Rule 9a: compare the type and subtype and ignore media-type parameters.
export function mediaTypeOf(value) {
  return String(value ?? '').split(';')[0].trim().toLowerCase();
}

// Rule 9a: an `https` source rejects a response with another media type.
export function assertMediaType(value) {
  const received = mediaTypeOf(value);
  if (received !== SNAPSHOT_MEDIA_TYPE) {
    throw new SnapshotError(`the response media type is ${printable(received) || 'missing'}; this reader accepts ${SNAPSHOT_MEDIA_TYPE}`);
  }
}

function requireField(object, field, type, path) {
  const value = object[field];
  const ok = type === 'array' ? Array.isArray(value) : type === 'object' ? isObject(value) : typeof value === type;
  if (ok) return value;
  const article = type === 'array' || type === 'object' ? 'an' : 'a';
  const received = value === undefined ? 'missing' : Array.isArray(value) ? 'an array' : `a ${typeof value}`;
  throw new SnapshotError(`${path}${field} is ${received}; it must be ${article} ${type}`);
}

// Rule 4g: the canonical form of an `https` source locator. The command turns a
// rejection into its own usage error (rule 37f).
export function canonicalLocator(value) {
  let url;
  try { url = new URL(String(value ?? '').trim()); }
  catch { throw new SnapshotError('the locator is not an absolute URL'); }
  if (url.protocol !== 'https:') throw new SnapshotError('the locator must use the https scheme');
  if (url.username || url.password) throw new SnapshotError('the locator must not hold user info');
  if (url.search) throw new SnapshotError('the locator must not hold a query string');
  if (url.hash) throw new SnapshotError('the locator must not hold a fragment');
  const port = url.port && url.port !== '443' ? `:${url.port}` : '';
  return `https://${url.hostname.toLowerCase()}${port}${url.pathname}`;
}

// Rules 11, 12, 12a, 13, 14, 16a, and rule 6. Returns the same object so the
// caller keeps the writer's field order.
export function validateSnapshot(value) {
  if (!isObject(value)) throw new SnapshotError('the snapshot is not a JSON object');

  // Rule 11: the error names the received version and the supported version.
  const version = value.version;
  if (version !== SNAPSHOT_VERSION) {
    throw new SnapshotError(version === undefined
      ? 'the snapshot version is missing; this reader supports version 1'
      : `the snapshot version is ${printable(JSON.stringify(version))}; this reader supports version 1`);
  }

  // Rule 12: a missing required top-level field or a wrong type names the field.
  const session = requireField(value, 'session', 'object', '');
  const source = requireField(value, 'source', 'object', '');
  requireField(value, 'created', 'string', '');
  requireField(value, 'updated', 'string', '');
  const records = requireField(value, 'records', 'array', '');
  const limits = requireField(value, 'limits', 'object', '');

  // Rule 12a: the same for the nested fields.
  requireField(session, 'id', 'string', 'session.');
  requireField(session, 'title', 'string', 'session.');
  requireField(source, 'kind', 'string', 'source.');
  requireField(source, 'locator', 'string', 'source.');
  requireField(source, 'retrievedAt', 'string', 'source.');
  // Rule 14: a `limits` object with a missing field or a wrong type is rejected.
  requireField(limits, 'maxRecords', 'number', 'limits.');
  requireField(limits, 'maxRecordBytes', 'number', 'limits.');
  requireField(limits, 'maxBytes', 'number', 'limits.');

  // Rule 6: 0 to 10,000 records. Rule 7a fixes the limit and rule 14 says the
  // reader applies its own value, not the one in `limits`.
  if (records.length > MAX_RECORDS) throw new SnapshotError(`the snapshot holds ${records.length} records; this reader accepts ${MAX_RECORDS}`);

  for (const [index, record] of records.entries()) {
    if (!isObject(record)) throw new SnapshotError(`records[${index}] is not an object`);
    // Rules 1, 2, and 6a of `record-format.md`.
    const id = requireField(record, 'id', 'string', `records[${index}].`);
    if (id.length > 200) throw new SnapshotError(`records[${index}].id holds ${id.length} characters; the limit is 200`);
    requireField(record, 'kind', 'string', `records[${index}].`);
    requireField(record, 'timestamp', 'number', `records[${index}].`);
    // Rule 16a: drop nothing, reject the field, and name it.
    for (const field of Object.keys(record)) {
      if (!RECORD_FIELDS.includes(field)) throw new SnapshotError(`records[${index}] holds the field "${printable(field)}"; it is not in the record allowlist`);
    }
    // Rule 8: each record serializes to at most 128 KiB.
    const size = Buffer.byteLength(JSON.stringify(record));
    if (size > MAX_RECORD_BYTES) throw new SnapshotError(`records[${index}] holds ${size} bytes; the record limit is ${MAX_RECORD_BYTES}`);
  }

  return value;
}
