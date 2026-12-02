# GroupGuard Project State

Updated: 2026-12-02

## Current repository and release state

- Production source branch: main at 580f9176d275ca4bff7202162f790cef895c6bee.
- Product code merge for GG-UX-001: 4a5e44a3a12e36e21de2d31739c5180229aee1e8; the current main head is the subsequent automated plugin.json metadata commit.
- PR #99 is merged. Its main-push GroupGuard CI, GroupGuard Build, Build & Release Plugins, and SnowLuma Service Build runs passed; browser acceptance passed 16/16 on the exact PR candidate.
- The updater artifact verified for the merged code is artifact 15519181223 from GroupGuard Build run 46706659808 (1,467,179 bytes; SHA-256 96e3cf9136c0bbe7679e59653391071433bb81447e6ec5e7265d962f5c387b02).
- Actual production runtime deployment/version has not been independently verified; CI success is not runtime deployment evidence.
- Open historical PRs #56 (query delivery observability) and #97 (overview output parity) remain open and were not merged by GG-UX-001.

## GG-UX-001 (2026-12-02) — merged to main via PR #99

Fresh-main implementation replaces the need to merge historical PR #56. The candidate implements T0–T9 lifecycle tracing, actual OneBot confirmation, bounded SQLite persistence/recovery and rollups, HMAC group aliases, authenticated experience dashboard, structured feedback, version comparisons, deterministic issue detection and privacy-safe JSON task evidence export. Production dependency audit was repaired using a registry-generated lockfile (Jimp 1.7.0, undici 7.30.1); full CI/build/browser acceptance passed at candidate commit 1196b46105e2ba0567185f65d0ccbed4ea327873. Subsequent changes require their own exact-head verification. Main push build and unexpired self-update artifact, not this document, establish release readiness.

Limitations: T0 is dispatcher entry rather than transport receipt; unmatched chat is not collected. The current upstream does not expose per-request internal queue/account/render timings; optional allowlisted API timing metadata is supported without requiring upstream upgrades. Rule-based issue detection/export is not autonomous LLM execution or automatic task creation. Feedback is administrator-entered classification, not a direct QQ satisfaction/read signal. ARM resource measurements and live host identity require separate verification. No production deployment authorized or performed in this task.

## Current translation-fallback change (2026-10-19)

PR #96 records the English output-translation failure differentiation: privacy-safe, code-only fallback diagnostics; conservative business failure categories independent of translator failure; and output-locale regression coverage. The same PR advances the directly used undici dependency to 7.29.1 to clear the newly failing production dependency audit. The change does not modify lolapisevers, its upstream sources, or any ARM runtime. GitHub build/merge status and live production identity require separate verification; never infer an ARM deployment from this repository record.

## Phase status

The 2026-09 GroupGuard security/reliability audit and hardening campaign is **complete**.

Current audit disposition:

- must-fix active: **0**;
- worth-doing active: **0**;
- deferred maintenance: **4**;
- closed/completed/reclassified audit categories: **8**;
- source-shape behavior classes remaining in the project-wide verifier: **0**.

Do not automatically reopen completed findings from old chat notes. Start future work from fresh `main` evidence and one explicit scope.

## Canonical repository state

- main remains the only production source branch.
- Current main: 580f9176d275ca4bff7202162f790cef895c6bee.
- PR #99 merged code commit: 4a5e44a3a12e36e21de2d31739c5180229aee1e8.
- Automated metadata commit 580f9176 changes the release plugin metadata only.
- PR #56 and PR #97 remain open; neither is assumed compatible or ready to merge.
- GG-STORAGE-001 is developed independently from the current main baseline; no direct production-branch edits are permitted.

## Production rollout evidence

The operator explicitly authorized a production WebUI self-update after the audit campaign.

For the first host in the rollout sequence (89), operator-provided WebUI evidence showed:

- self-update state `complete / complete`;
- progress `100%`;
- message indicating the new version started and passed commit verification;
- writable application directory and managed runtime entry reported true.

The same captured page still displayed the pre-update `currentCommit` value while also reporting the newer successful candidate. That is internally inconsistent/stale presentation, so the exact post-refresh running commit has **not** been recorded as independently confirmed in canonical evidence yet. Do not replace this with an inferred value merely because the updater state said complete.

The second host (121) was discussed as the next rollout target, but no post-update exact-build/health evidence has been captured here yet.

A GitHub Actions PAT used by WebUI self-update was printed into the conversation during operator troubleshooting. Its value is intentionally not recorded here. Treat that credential as exposed and rotate/revoke it before relying on it for continued production operations.

Until fresh WebUI `/api/build-info`/health or equivalent operator evidence confirms each host, production runtime identity remains host-specific and not fully closed by repository evidence alone.

## Completed campaign highlights

Security/reliability work completed during the campaign includes:

- prefix-only activation authority disabled and malformed authorization durations fail closed (#64 / GG-AUD-019 + GG-AUD-026);
- authorization timer/send rejection handling hardened (#64 + #75 / GG-AUD-001);
- authenticated query-test SSRF and unbounded response constrained (#66 / GG-AUD-021);
- DNS TOCTOU hardened with per-hop validation/socket pinning (#67 / GG-AUD-022);
- unsafe cookie-auth mutations protected by same-host Origin checks (#68 / GG-AUD-023);
- SUB resource realpath/regular-file containment (#69 / GG-AUD-024);
- Lanzou domain boundary validation (#70 / GG-AUD-029);
- paid-license gating fixed (#71 / GG-AUD-025);
- opaque signed WebUI browser session introduced (#72 / GG-AUD-028);
- legacy authorization descriptor mapping fixed (#73 / GG-AUD-020);
- malformed/missing group identity now fails closed (#74 / GG-AUD-027);
- behavior coverage replaced the remaining source-shape runtime assertions;
- stored per-group config is typed as sparse overrides while effective settings remain complete (#91 / GG-AUD-014);
- first group system-write mutation no longer freezes unrelated inherited global values (#91);
- Node 22 primary CI and Node 24 formal build evidence were reconciled without forcing unnecessary code changes (#92 / GG-AUD-015);
- aggregate verifier/build chains were centralized into a serial fail-fast suite runner without changing verifier order or release behavior (#93 / GG-AUD-006).

## Deferred maintenance — not current blockers

Do not start these automatically:

- **GG-AUD-007** — tighten `any` only at specific external/trust boundaries; no repo-wide purge.
- **GG-AUD-013** — `StorageAdapter` remains a multi-domain monolith; decomposition requires a dedicated architecture plan and behavior coverage.
- **GG-AUD-018** — additional architecture-lint coverage is preventive governance work, not a current defect.
- **GG-AUD-030 P3** — unused symbols/parameters/types are bounded cleanup, not release-blocking work.

## Repository hygiene

- PR #56 (`perf: trace queued query delivery stages`) is the only open PR at this phase closeout and remains an independent performance-observability change. Do not merge, close or fold it into unrelated maintenance without fresh scope review.
- Historical PR #45 (`docs: record runtime recovery and config migration`) was closed unmerged on 2026-09-17 after its still-useful runtime/container/migration lessons were absorbed into canonical knowledge. Its old 2026-08 `PROJECT_STATE` snapshot must not be merged onto modern `main`.
- Temporary merged task branches may still exist remotely when the available connector cannot safely delete refs. Never claim deletion without performing it.

## Next operation

Complete GG-STORAGE-001 on the isolated branch feat/gg-storage-lifecycle-20261202 and draft PR #100. Required gates: storage lifecycle integration tests, shell/Node backup worker syntax tests, archive layout checks, existing GroupGuard CI/build, and browser acceptance. Keep automatic cleanup disabled by default; do not deploy or restart production until the exact-main release artifact is verified and a staging restore rehearsal is complete.
