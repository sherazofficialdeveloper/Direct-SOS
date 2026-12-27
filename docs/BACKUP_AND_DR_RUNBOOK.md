# Direct SOS — Backup & Disaster Recovery Runbook

## 1. Automated Code Utilities
- **Logical Backup + SHA-256 Manifest:** `backend/scripts/backup-mongodb.js`
- **Integrity Verification & Staging Restore:** `backend/scripts/restore-verify-mongodb.js`

## 2. Running a Logical Backup (User-Owned Execution)
```bash
MONGODB_URI="<your-connection-string>" MONGODB_DB_NAME="<db>" node scripts/backup-mongodb.js --out ./backups
```
- Never commit `backups/` or `.env` to Git.
- Every collection is exported with a `manifest.json` containing SHA-256 checksums and exact document counts.

## 3. Verifying Backup Integrity (Dry-Run)
```bash
node scripts/restore-verify-mongodb.js --dir ./backups/backup-<timestamp>
```

## 4. Staging Restore Verification
```bash
MONGODB_URI="<staging-uri>" node scripts/restore-verify-mongodb.js --dir ./backups/backup-<timestamp> --apply --target-db directsos_restore_verify
```

## 5. Production Atlas Snapshots (User-Owned)
Enable MongoDB Atlas Continuous Cloud Backup / scheduled snapshots with point-in-time recovery and test an actual restore to a staging cluster before production go-live.

