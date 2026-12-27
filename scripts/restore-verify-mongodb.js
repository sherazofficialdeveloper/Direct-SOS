#!/usr/bin/env node
/**
 * Backup integrity verification & staging restore utility.
 * Usage:
 *   node scripts/restore-verify-mongodb.js --dir ./backups/backup-... [--apply --target-db directsos_restore_test]
 *
 * Defaults to --dry-run (verifies manifest + SHA-256 checksums without writing to any DB).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const mongoose = require('mongoose');

async function main() {
  const dirIdx = process.argv.indexOf('--dir');
  if (dirIdx === -1 || !process.argv[dirIdx + 1]) {
    console.error('ERROR: --dir <backup-directory> is required.');
    process.exit(1);
  }
  const backupDir = path.resolve(process.argv[dirIdx + 1]);
  const manifestPath = path.join(backupDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    console.error('ERROR: manifest.json not found in backup directory.');
    process.exit(1);
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  for (const entry of manifest.collections || []) {
    const filePath = path.join(backupDir, entry.file);
    if (!fs.existsSync(filePath)) {
      throw new Error(`Missing collection file: ${entry.file}`);
    }
    const content = fs.readFileSync(filePath, 'utf8');
    const actualHash = crypto.createHash('sha256').update(content, 'utf8').digest('hex');
    if (actualHash !== entry.sha256) {
      throw new Error(`Checksum mismatch for ${entry.file}`);
    }
    const parsed = JSON.parse(content);
    if (!Array.isArray(parsed) || parsed.length !== entry.documentCount) {
      throw new Error(`Document count mismatch for ${entry.file}`);
    }
  }
  console.log(`Integrity verified: ${(manifest.collections || []).length} collections passed SHA-256 and count checks.`);

  const apply = process.argv.includes('--apply');
  if (!apply) {
    console.log('Dry-run complete. Pass --apply --target-db <staging_db_name> to restore into a staging database.');
    return;
  }

  const uri = process.env.MONGODB_URI;
  const dbIdx = process.argv.indexOf('--target-db');
  const targetDb = dbIdx >= 0 ? process.argv[dbIdx + 1] : null;
  if (!uri || !targetDb) {
    console.error('ERROR: MONGODB_URI and --target-db are required for --apply.');
    process.exit(1);
  }

  await mongoose.connect(uri, { dbName: targetDb });
  const db = mongoose.connection.db;
  for (const entry of manifest.collections || []) {
    const docs = JSON.parse(fs.readFileSync(path.join(backupDir, entry.file), 'utf8'));
    if (docs.length > 0) {
      await db.collection(entry.name).insertMany(docs, { ordered: false });
    }
    const count = await db.collection(entry.name).countDocuments();
    if (count < docs.length) {
      throw new Error(`Restore count verification failed for ${entry.name}`);
    }
  }
  await mongoose.disconnect();
  console.log(`Staging restore & verification complete in database "${targetDb}".`);
}

main().catch((err) => {
  console.error('Restore verification failed:', err.message);
  process.exit(1);
});

