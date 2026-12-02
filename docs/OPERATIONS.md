# GroupGuard Operations

## Query experience dashboard (GG-UX-001)

After installing an exact-main successful GroupGuard Build self-update artifact, open the authenticated WebUI experience page. Use query breakdown, stages, group aliases, versions, trend and candidate issue export. Empty windows are no evidence, not zero failure rate. Compare comparable command and version cohorts, inspect sample counts and observation-loss indicators. Administrator feedback accepts categories only. SQLite detail is capped at 50,000 rows/30 days; hourly rollups 90 days, daily 365 days, total rollups capped at 200,000; feedback 90 days/10,000. Keep runtime SQLite/config intact on upgrade. Actual ARM overhead and post-update commit must be checked on each host.

## Production boundary

Canonical development happens in `D:\project2\groupguard-system` on Windows. ARM runtimes such as `192.168.3.89` and `192.168.3.121` are separate production hosts.

Repository changes, successful CI, or a downloadable artifact do not by themselves authorize a production change. Production deployment/restart requires explicit user intent in the current task.

Production code deployment is code-only. Do not overwrite runtime `config.json`, SQLite/data, logs, credentials, or secrets.

## Current host topology

The two production hosts are not layout-identical.

### 192.168.3.89

Historical verified topology:

- SSH user: `root`;
- container: `groupguard-snowluma`;
- application root: `/mnt/sda1/groupguard/app`;
- backup root: `/mnt/sda1/groupguard/backups`.

### 192.168.3.121

Read-only runtime diagnostics on 2026-08-28 observed:

- SSH user: `root`;
- container: `groupguard-snowluma`;
- container workdir: `/app`;
- host bind mount: `/mnt/groupguard-data/groupguard/app -> /app`;
- WebUI/query listener: `6108`.

Do not use `/mnt/sda1/groupguard/app` as a hard-coded 121 path. The deploy flow must resolve each host independently from live container mounts and verify existing `config/`, `data/`, and `dist/snowluma-service.mjs` before mutation.

## Accepted battle-query production baseline

PR `#50` fixed battle output-preference ownership. The accepted implementation commit is:

```text
23ed0084eb2214e591a0108b5b82d33fb10b00ba
```

The operator reported replacing the same accepted SnowLuma `dist` on both 89 and 121. 121 was then tested with `查战绩` and returned the expected image result.

Battle output precedence is:

```text
active explicit group lolQueryOutputFormat
    > queryCommandProfiles.lol_battle.outputFormat
    > built-in image default
```

A `useGlobal=true` row does not reactivate dormant historical group values.

## Standard Windows single-host update workflow

After an accepted change has been merged to `main`, the repository-based single-host launcher is:

```text
GROUPGUARD-UPDATE.cmd
```

The workflow must:

1. require the canonical repository and a clean worktree;
2. update local `main` using strict fast-forward only;
3. require local `HEAD == origin/main`;
4. install dependencies from the lockfile;
5. run the automated test suite;
6. build SnowLuma `dist` with exact commit metadata;
7. package the candidate and calculate SHA-256;
8. verify SSH connectivity;
9. resolve/verify the target app topology;
10. create a timestamped code backup and pending deployment state;
11. switch only plugin code;
12. restart `groupguard-snowluma`;
13. make authenticated `/api/build-info` and `/api/health` checks;
14. require exact running commit identity, non-dirty build metadata, and ready health;
15. automatically restore the previous code when post-switch verification fails;
16. persist deployment state under `%LOCALAPPDATA%\GroupGuard\deployment-state`.

Native process exit codes are authoritative. Windows PowerShell 5.1 SSH stderr text alone is not treated as failure.

## One-click dual-host deployment

For an explicitly authorized 89 + 121 deployment, use the audited dual-host bundle or repository launcher.

Before either host changes code, the launcher must perform a read-only topology preflight on both hosts. The resolver may accept a configured path only when it is associated with the live container and contains the required existing runtime layout. If the configured path is wrong, it may select one unique safe candidate from the live container mounts. If topology cannot be proved uniquely, deployment stops before mutation.

The deployment order is:

1. verify both host topology profiles;
2. deploy 89;
3. require exact-build health on 89;
4. deploy 121;
5. require exact-build health on 121.

Fleet invariant:

> Either both hosts finish on the accepted new commit, or hosts already completed by that release attempt are rolled back in reverse order to their recorded pre-deployment code.

Never deliberately leave a release split across 89 and 121 after a later-host failure.

## Immutable GitHub Actions deployment bundle

`GroupGuard Build` produces an artifact named:

```text
groupguard-deployment-bundle-<commit>
```

This is the preferred download-and-run handoff when the operator does not want to compile locally.

The bundle contains:

- `DEPLOY-GROUPGUARD-89-121.cmd`;
- `groupguard-deploy-bundle.ps1`;
- `groupguard-remote-topology.sh`;
- `groupguard-remote-deploy.sh`;
- `groupguard-remote-rollback.sh`;
- `groupguard-dist.tar.gz` with prebuilt SnowLuma `dist`;
- `manifest.json` with exact commit, release id, SHA-256, build time, and workflow-run id;
- `README.txt`.

The build validates `dist/build-info.json`, hashes the archive, runs the bundle preflight, tests topology fallback behavior, and runs a Windows PowerShell 5.1 startup preflight.

Use a bundle produced from an accepted `main` commit, not a PR-head artifact, for production.

### Rebuild the latest downloadable bundle

Actions artifacts have finite retention. `GroupGuard Build` therefore supports manual `workflow_dispatch`.

If the previously accepted artifact has expired or a fresh package is needed without changing source code:

1. open the repository's **Actions** page;
2. select **GroupGuard Build**;
3. choose **Run workflow** on `main`;
4. wait for both the Linux build and Windows PowerShell 5.1 preflight to succeed;
5. download `groupguard-deployment-bundle-<current-main-commit>`.

A manually dispatched run builds the exact current `main` commit and embeds that SHA in `dist/build-info.json` and the bundle manifest. This makes the current repository state reproducibly downloadable even after older artifacts expire.

For the accepted PR #50 merge, the successful main build run `33133786572` produced:

```text
groupguard-deployment-bundle-23ed0084eb2214e591a0108b5b82d33fb10b00ba
```

Artifact id: `9671262220`  
Digest: `sha256:9583d103d6783a0bc321d8bf83768380006f34b1c0fb3f31cc042650d5870e6e`

## Manual `dist` replacement

Manual `dist` replacement is acceptable only when the operator explicitly chooses it and understands that it bypasses the bundle's automatic backup/topology/rollback orchestration.

When doing it manually:

- replace only the built `dist` directory;
- preserve `config`, `data`, SQLite, logs, credentials, and secrets;
- restart only the intended `groupguard-snowluma` container;
- verify `/api/build-info` and `/api/health` afterward when possible;
- run a business-level query test for the behavior being changed.

For the 2026-08-28 battle fix, the operator replaced `dist` on both 89 and 121 and confirmed the 121 battle image path works.

## Manual rollback

For a business-level problem discovered after a technically healthy deployment, use the recorded rollback workflow rather than replacing arbitrary historical files.

The rollback path restores the recorded code backup, restarts the intended `groupguard-snowluma` container, and verifies the restored build using authenticated `/api/build-info` and `/api/health` checks. Runtime config/data/logs/secrets remain untouched.

For a failed multi-host deployment, automatic fleet reconciliation is separate from a later business rollback: hosts completed by the failed release attempt are rolled back in reverse order so the fleet does not remain intentionally split.

## Global output-language operations

The WebUI advanced/global configuration includes `机器人全局输出语言`:

- `zh-CN` — 简体中文（默认）;
- `zh-TW` — 繁體中文;
- `en` — English.

Saving the selector patches `global.outputLocale`. Input command recognition is unchanged. Images/files are not translated. Stored administrator-authored Q&A/source text is not rewritten.

Translation-provider controls are:

```text
GROUPGUARD_TRANSLATE_ENDPOINT
GROUPGUARD_TRANSLATE_API_KEY
GROUPGUARD_TRANSLATE_ALLOW_PUBLIC_FALLBACK
```

Network translation is disabled when `GROUPGUARD_TRANSLATE_ENDPOINT` is unset or `off`. Configure an endpoint only after approving the privacy boundary.When English translation is unavailable, user-visible query errors now include a business category plus a separate translation-failure code where a recognizable short error notice exists. Unrecognized text instead reports that English translation failed and the query outcome is unknown. Logs include throttled `output_translation_fallback code=...` warnings; they intentionally omit the message body and provider details. No external provider is activated by this fallback. Test both recognizable failures and successful custom responses before rolling out the change.

 Public fallback is disabled unless `GROUPGUARD_TRANSLATE_ALLOW_PUBLIC_FALLBACK` is explicitly enabled. Do not enable `TARGET_FILE_PUSH_ALLOW_PRIVATE_DOWNLOADS` in production; it exists only for isolated local contract tests.

The target-file callback contract requires a positive monotonic `source_revision`. The producer must reuse the same revision when retrying the same source version and increase it only for a newer source version.

Never commit translation API keys or other runtime secrets.

## Safety rules

- No force push, hard reset, history-rewriting rebase, clean, or stash as automatic deployment recovery.
- Stop if local history cannot strict-fast-forward to canonical `origin/main`.
- Do not build on ARM production hosts when a Windows/GitHub Actions build is available.
- Verify both host topologies before a multi-host code switch.
- Never create a guessed application directory to make deployment proceed.
- Keep runtime configuration/data/logs/secrets outside the replacement set.
- Create and validate a rollback point before code switch when using the audited deploy workflow.
- Persisted deployment state is untrusted data; remote helpers parse it as data and never `source`, dot-load, or `eval` it.
- A failed post-switch exact-build/health check must restore the previous code or clearly surface incomplete recovery.


## Storage lifecycle operations

1. Open the admin WebUI and select 存储管理 (/storage.html).
2. On first upgrade, inspect the read-only overview. Automatic maintenance remains disabled.
3. Review the generated preview: historical rows, legacy join-answer redaction count, terminal task count, and exact managed backup candidates.
4. Run manual cleanup only after reviewing the preview. Cleanup is bounded per table and may require subsequent runs for a large backlog.
5. Enable automatic maintenance only when the preview and retention policy are accepted. It then runs every six hours.
6. Use 创建一致性备份快照 before risky configuration or release changes. The snapshot includes a standalone SQLite database produced by VACUUM INTO, an integrity-check result and SHA-256 manifest.
7. Monitor the disk warning (90% used or less than 512 MiB available). Snapshot creation and self-update extraction refuse to consume the configured reserve when filesystem statistics are available.

Do not copy a live groupguard.db together with its -wal/-shm files as a backup. Do not run VACUUM against the live database while the service is active.

### SnowLuma host backup script

scripts/ops/Backup-SnowLuma.ps1 is restricted to the 89 SnowLuma host path and groupguard-snowluma container. It checks the /app bind mount and aborts if data/backup directories are nested Docker mounts that the host archive would miss. It creates and verifies a consistent SQLite snapshot inside the running container before archiving. Do not reuse its default host/container/path on another machine without first verifying that machine's actual mounts and runtime environment.

A live restore rehearsal on the actual ARM host remains required before treating a backup as proven recoverable. See STORAGE_LIFECYCLE.md.
