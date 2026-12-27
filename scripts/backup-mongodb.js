#!/usr/bin/env node
/**
 * Safe MongoDB logical backup & SHA-256 integrity manifest generator.
 * Usage:
 *   MONGODB_URI="mongodb+srv://..." node scripts/backup-mongodb.js [--out ./backups]
 *
 * Never logs credentials or connection URIs.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const mongoose = require('mongoose');

async function main() {
  const uri = process.env.MONGODB_URI;
  const dbName = process.env.MONGODB_DB_NAME || undefined;
  if (!uri) {
    console.error('ERROR: MONGODB_URI environment variable is required.');
    process.exit(1);
  }

  const outIdx = process.argv.indexOf('--out');
  const baseOut = outIdx >= 0 && process.argv[outIdx + 1]
    ? path.resolve(process.argv[outIdx + 1])
    : path.resolve(__dirname, '..', 'backups');

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = path.join(baseOut, `backup-${stamp}`);
  fs.mkdirSync(backupDir, { recursive: true });

  await mongoose.connect(uri, dbName ? { dbName } : {});
  const db = mongoose.connection.db;
  const collections = await db.listCollections().toArray();

  const manifest = {
    createdAt: new Date().toISOString(),
    database: db.databaseName,
    collections: [],
  };

  for (const col of collections) {
    const docs = await db.collection(col.name).find({}).toArray();
    const fileName = `${col.name}.json`;
    const filePath = path.join(backupDir, fileName);
    const serialized = JSON.stringify(docs, null, 2);
    fs.writeFileSync(filePath, serialized, 'utf8');
    const sha256 = crypto.createHash('sha256').update(serialized, 'utf8').digest('hex');
    manifest.collections.push({
      name: col.name,
      file: fileName,
      documentCount: docs.length,
      sha256,
    });
  }

  fs.writeFileSync(path.join(backupDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  await mongoose.disconnect();
  console.log(`Backup completed: ${backupDir} (${manifest.collections.length} collections)`);
}

main().catch((err) => {
  console.error('Backup failed:', err.message);
  process.exit(1);
});

