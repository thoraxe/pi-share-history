import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createService } from '../server/index.mjs';
import { backupInto } from '../scripts/backup.mjs';

// The operator backup tooling. `VACUUM INTO` writes a consistent copy that
// includes acknowledged writes still sitting in the WAL file.
test('backup writes a consistent copy that opens with the same schema and data', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-backup-'));
  const target = join(dir, 'backup.sqlite');
  try {
    const service = createService({ dataDir: dir, uploadKey: 'backup-test-key-at-least-24-chars', publicUrl: 'http://localhost:9080' });
    await new Promise(resolve => service.server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${service.server.address().port}`;
    const created = await fetch(base + '/api/shares', {
      method: 'POST', headers: { Authorization: 'Bearer backup-test-key-at-least-24-chars', 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'backed up' }),
    }).then(r => r.json());
    const stored = await fetch(`${base}/api/shares/${created.id}/records`, {
      method: 'POST', headers: { Authorization: `Bearer ${created.ownerKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ records: [{ id: 'r1', kind: 'user', timestamp: 1, text: 'hello' }], live: false }),
    });
    assert.equal(stored.ok, true, `records store failed: ${stored.status} ${await stored.text()}`);
    await service.close();

    assert.equal(existsSync(target), false);
    backupInto(dir, target);
    assert.equal(existsSync(target), true);

    const copy = new DatabaseSync(target, { readOnly: true });
    try {
      assert.equal(copy.prepare('PRAGMA user_version').get().user_version, 1);
      const shares = copy.prepare('SELECT id FROM shares').all();
      assert.equal(shares.length, 1);
      assert.equal(copy.prepare('SELECT COUNT(*) AS n FROM records').get().n, 1);
    } finally { copy.close(); }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('backup refuses to overwrite an existing file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-backup-'));
  const target = join(dir, 'backup.sqlite');
  try {
    const db = new DatabaseSync(join(dir, 'history.sqlite'));
    db.close();
    backupInto(dir, target);
    assert.throws(() => backupInto(dir, target), /exists|VACUUM/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
