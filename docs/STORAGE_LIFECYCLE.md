# GroupGuard 数据生命周期与存储容量治理

Updated: 2026-12-02

## Purpose

This document defines the storage lifecycle contract implemented by GG-STORAGE-001. It is intentionally conservative: runtime storage is inventoried centrally, but only explicitly classified historical data and exact managed backup names are eligible for automatic cleanup.

## Storage roots and ownership

- SQLite: groupguard.db under configured dataDir; WAL and SHM are sidecars owned by SQLite.
- Runtime JSON state: configured dataDir, including dynamic-command metrics, circuit-breaker state, response cache, runtime observability, command-plugin state, invite statistics, target-file-push state, group-file-mirror state, and LOL notification state.
- Backups: configured backupDir.
- Configuration and plugin assets remain in their existing config/source locations.
- Runtime data, logs, and backups are host-owned state and are ignored by Git. The checked-in data/pianzi-index.js remains a source asset and is not ignored.

The command-plugin state loader reads the legacy config-root file when the new dataDir file does not yet exist, then migrates it atomically. Invite statistics now resolve beneath configured dataDir.

## Lifecycle scheduler and safety defaults

- Startup performs a read-only inventory scan.
- Automatic maintenance defaults to **disabled**.
- An administrator can preview the exact database and backup candidates, then manually run maintenance.
- After explicit enablement, the scheduler runs every six hours.
- A single in-flight maintenance promise prevents overlapping runs.
- Per-table deletion is bounded to at most 5,000 rows per maintenance pass; large backlogs drain over subsequent passes.
- Cleanup history is bounded to the latest 20 runs.
- The scheduler never deletes durable business tables or pending/in-progress work.
- Online maintenance uses a PASSIVE WAL checkpoint. It does not run blocking VACUUM against the live database.

## Retention policy

| Asset | Retention | Count / byte cap |
|---|---:|---:|
| join_logs | 30 days | 10,000 rows |
| sub_gameplay_events | 90 days | 50,000 rows |
| audit_events | 30 days | 20,000 rows |
| bot_send_events | 30 days | 20,000 rows |
| action_queue_events | 7 days | 50,000 rows |
| ux_query_requests | 30 days | 50,000 rows |
| ux_query_rollups | hourly 90 days; daily 365 days | 200,000 rows combined |
| ux_query_feedback | 90 days | 10,000 rows |
| Completed recall tasks | 3 days after terminal status | 5,000 rows per pass |
| WebUI snapshots | 30 days | 10 snapshots / 512 MiB |
| Manual archives | 180 days | 10 archives / 2 GiB |
| Incomplete WebUI snapshots | 1 day grace period | exact managed name only |
| Orphaned manual SQLite snapshot temp files | 1 day grace period | exact managed name only |

For each backup class, the newest valid backup is retained even if it alone exceeds the configured byte budget. Unknown names, arbitrary directories, symlinks, and non-managed files are never selected for deletion.

## Protected data

The lifecycle engine does not prune:

- group configuration, QA, activity, sign-in, invitation relationships, warnings, scammer records, contact-risk records;
- gameplay player/contracts/racing/resource state;
- authorization credentials or account secrets;
- pending/active recall tasks, pending file cleanup, queued delivery work, or other non-terminal jobs;
- arbitrary files outside the exact backup allowlist.

Join verification no longer persists raw answer text or expected/actual passphrases. Legacy matching evidence is redacted in bounded batches.

## SQLite and physical capacity

- WAL mode remains enabled.
- journal_size_limit is set to 16 MiB and wal_autocheckpoint to 1,000 frames.
- Database inventory reports DB/WAL/SHM bytes, page count, page size, freelist pages, and estimated reusable bytes.
- DELETE creates reusable free pages; it does not guarantee the database file shrinks.
- Online maintenance only performs a PASSIVE checkpoint. It deliberately does not perform a blocking live VACUUM.
- Consistent snapshots use VACUUM INTO to a new file and then require PRAGMA integrity_check = ok.
- Snapshot and update extraction paths check available filesystem capacity and preserve a 64 MiB reserve where filesystem statistics are supported.

The WebUI warns when the data filesystem is at least 90% used or has less than 512 MiB available. The warning is advisory; it does not silently discard business data.

## Backup format and recovery

WebUI snapshots contain the config file, dynamic-command config, a standalone SQLite snapshot, and a manifest with file sizes and SHA-256 hashes. The manifest records a successful SQLite integrity check.

The host script scripts/ops/Backup-SnowLuma.ps1 is intentionally restricted to the SnowLuma host path under /mnt/sda1/groupguard/ and container groupguard-snowluma. It verifies the container's /app bind mount, rejects nested data/backup mounts it cannot archive safely, checks free space, creates the database snapshot inside the running container using VACUUM INTO, verifies integrity, excludes the live DB/WAL/SHM trio from the tar input, and inserts the standalone snapshot as data/groupguard.db.

A restore rehearsal must be performed on a staging copy before relying on a backup:
1. Stop the target service/container.
2. Verify the archive checksum and inspect its contents.
3. Extract to a staging directory; verify the snapshot database with PRAGMA integrity_check.
4. Restore config, dist, and data to the intended mounted paths.
5. Remove stale groupguard.db-wal and groupguard.db-shm only while the service is stopped.
6. Start the service and verify startup, schema migration, business records, and WebUI health.

The automated test suite verifies snapshot creation, integrity, manifest hashes, archive layout, sidecar exclusion, retention, and recovery-readable database contents. A live ARM host restore rehearsal remains a deployment acceptance item.

## WebUI and API

- GET /api/storage/overview: disk usage, directory inventory, SQLite size/WAL/freelist, table counts, policy and recent maintenance history.
- GET /api/storage/preview: exact retention row counts, legacy privacy-redaction count, and managed backup candidates.
- POST /api/storage/maintenance: explicit enable/disable or confirmed manual run.
- POST /api/backups/snapshot: create a consistent WebUI snapshot.

The WebUI page is /storage.html, linked from the existing admin navigation. Automatic maintenance remains off until explicitly enabled.

## Operational limitations

- No production host or live data was accessed during code development.
- Actual ARM disk usage, database size, growth rates, and filesystem free space must be collected from the deployed host.
- Historical Git objects still contain older tracked runtime JSON/log content; this change removes current tracked copies and adds ignore rules but does not rewrite public Git history.
- The retention values are fixed defaults in this release; editing per-table retention values in WebUI is not part of this implementation.
