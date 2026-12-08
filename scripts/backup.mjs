// Operator backup tooling. Writes one consistent SQLite copy of the service
// database with `VACUUM INTO`, so a WAL file with acknowledged writes cannot be
// missed. The operator copies the backup file off the host. This script has no
// behavior rules in the spec; see the "Backups" section of README.md.

import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export function backupInto(dataDir, target) {
  const source = resolve(dataDir, 'history.sqlite');
  const destination = resolve(target);
  const db = new DatabaseSync(source, { readOnly: true });
  try {
    // A single-quoted literal, so a Windows path is never read as an identifier.
    db.exec(`VACUUM INTO '${destination.replace(/'/g, "''")}'`);
  } finally {
    db.close();
  }
  return destination;
}

const invoked = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invoked) {
  const [dataDir, target] = process.argv.slice(2);
  if (!dataDir || !target) {
    console.error('Usage: node scripts/backup.mjs <data dir> <backup file>');
    console.error('The backup file must not exist yet; VACUUM INTO refuses to overwrite.');
    process.exit(1);
  }
  try {
    console.log(`Backup written to ${backupInto(dataDir, target)}`);
  } catch (error) {
    console.error(`Backup failed: ${error.message || error}`);
    process.exit(1);
  }
}
