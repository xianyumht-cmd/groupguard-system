# GroupGuard Architecture

## Query experience observability (GG-UX-001)

One dispatcher-recognized query owns a random trace UUID via AsyncLocalStorage. Queue tasks carry the same trace; T0–T9 marks are local monotonic offsets and repeated attempts accumulate measured phase durations. Direct forward sends have no fabricated queue marks. OneBot confirmation requires a message ID; timeout/disconnect remains unknown, not proof of failed delivery or reading. Business success and delivery confirmation are separate. The API client correlates matching echoed client UUID and valid server request UUID; optional meta.timing numeric fields query_ms, render_ms, delivery_prepare_ms, api_total_ms are finite bounded milliseconds, with missing fields absent. They are not added to GroupGuard end-to-end duration.

SQLite persists pending and terminal records, idempotent terminal rollups, hourly/day retention, feedback and a per-install HMAC group key. No raw user/group identity or query content in the new dataset. Event dedup is bounded, per-process, telemetry-only. The authenticated /ux.html and /api/ux endpoints expose aggregate metrics and sanitized evidence; local rules produce candidate tasks only, never automatic code/deploy changes. Existing upstream source-health snapshot is a distinct observation, not a user request counter.

## Group-aware self-recall lifecycle

Self-recall is part of the existing configuration inheritance model, not a separate notification-group schema. Runtime resolves `global.selfRecall` plus the active sparse group overlay through the canonical effective-config resolver. The WebUI may render inherited mode/delay values for convenience, but those effective values are not automatically persisted as group ownership.

Durable self-recall execution has two configuration gates:

```text
persisted/due self_recall
  -> resolve current effective group policy before dedup/rate-limit exits
  -> queue delay
  -> resolve current effective group policy again
  -> safeRecall / OneBot delete_msg
```

If either gate observes self-recall disabled, the durable row is terminally resolved with `skip_self_recall_disabled` and no host delete call is made. The second gate is required because configuration can change while the task waits.


## Global output localization

GroupGuard treats multilingual output as a final transport concern. The persisted source text remains authoritative; localization is applied immediately before the selected outbound transport sends text.

```text
business service / custom Q&A / query notice
        -> reply templates + outgoing-risk packaging
        -> transport routing
             |- OneBot -> output-locale egress transform -> WebSocket client
             `- Q群管家 -> output-locale egress transform -> Q群管家 text route
```

### Ownership and boundaries

- `config.global.outputLocale` owns the global mode; supported values are `zh-CN`, `zh-TW`, and `en`.
- Missing or invalid values resolve to `zh-CN`, preserving historical behavior.
- `src/services/output_locale_service.ts` owns locale normalization, common local translations, bounded translation cache/in-flight deduplication, and traversal of OneBot text/forward-node payloads.
- `src/services/output_locale_egress_guard.ts` is the runtime safety boundary. It protects URLs, CQ codes, placeholders, code blocks/spans, and Windows/POSIX paths before Traditional conversion and applies context-sensitive Traditional fixups without blindly changing ambiguous characters such as `后` in `皇后`.
- `src/services/output_translation_policy.ts` owns the external-translation privacy/fallback policy used by runtime egress.
- `src/standalone/onebot_action_caller.ts` is the final SnowLuma/generic-OneBot hook. Only send-message actions are transformed; unrelated OneBot actions pass through.
- `src/core/state-infra/plugin_state_context_adapter.ts` localizes the copy offered to Q群管家 before its alternate transport can bypass the OneBot caller. If Q群管家 falls back, the untouched original message continues to OneBot and is localized there exactly once.
- `src/reply_generator.ts` does not add Simplified-Chinese persona wrappers in non-`zh-CN` modes; final egress still remains the authoritative coverage layer.
- `src/standalone/admin/output_locale_webui_patch.ts` exposes the global selector without changing command recognition or rewriting stored Q&A.

### Localization invariants

- Only natural-language text is localized.
- Image/file/audio/video segments and their payloads remain untouched.
- URLs, CQ codes, template placeholders, code spans/blocks, and file paths are protected from translation/conversion and restored byte-for-byte.
- Custom Q&A and other administrator-authored source strings are never rewritten in config/SQLite; changing locale is reversible because conversion happens at send time.
- Forward nodes localize only their text content; node identity fields are preserved.
- Repeated arbitrary translations use a bounded in-memory cache and in-flight deduplication.
- Built-in high-frequency notices use local fast paths so common rate-limit, permission, and Q&A-link messages do not depend on a network translator.
- If arbitrary English translation is unavailable, runtime egress emits an English availability message rather than leaking Chinese into an explicitly English bot. Traditional mode retains deterministic local conversion/fixups as its offline fallback.

### External translation data boundary

Arbitrary natural-language text that cannot be satisfied by local fast paths may leave GroupGuard for machine translation. Protected spans are replaced with opaque `__GG...__` tokens before external translation, so raw URLs, CQ payloads, code, placeholders, and protected paths are not intentionally transmitted as their original values. The surrounding natural-language message still leaves the runtime and must be treated as externally processed data.

Runtime provider policy is deliberately explicit:

1. If `GROUPGUARD_TRANSLATE_ENDPOINT` is **unset**, network translation is disabled. Local deterministic translations remain available.
2. If `GROUPGUARD_TRANSLATE_ENDPOINT=off` (or is explicitly set empty), network translation is also disabled. No public fallback is attempted.
3. If `GROUPGUARD_TRANSLATE_ENDPOINT` is an explicit custom/private URL, only that endpoint is used by default. Failure does **not** silently send the same text to a public service.
4. Public fallback from a custom/private endpoint is allowed only when `GROUPGUARD_TRANSLATE_ALLOW_PUBLIC_FALLBACK=1|true|yes|on` is explicitly configured.
5. `GROUPGUARD_TRANSLATE_API_KEY` is sent only to the configured/default Libre-style POST endpoint; it is not sent to MyMemory.

The custom POST request has an approximately 3.5-second timeout. Explicitly enabled MyMemory public fallback has an approximately 2.5-second timeout and rejects oversized payloads above its local limit before sending. Provider failures are not persisted as message data. Successful arbitrary translations are cached in memory only, the cache is bounded, and remote translations share a global concurrency permit pool.

This external dependency is intentionally isolated behind `output_translation_policy.ts` so security/operations work can audit whether a deployment permits public egress without searching business command implementations.

## Configuration ownership and effective resolution

GroupGuard configuration has three explicit layers instead of treating one settings object as all three at once:

```text
config.json -> global full defaults
SQLite group_config -> sparse per-group overrides
                 \      /
                  deep merge
                     |
                     v
effective group config -> runtime-only resolved settings
```

### Sources of truth

- `config.json` / `config.global` owns the complete global defaults.
- SQLite `group_config` owns persistent per-group overrides.
- `config.json.groups` is not an independent source of truth during normal persistence; the persistence guard keeps it empty while SQLite owns group rows.
- Effective settings are computed at runtime and are never persisted as another full snapshot.

### Inheritance semantics

- no group row: the group inherits the normalized global settings;
- explicit `useGlobal=true`: whole-group inheritance; stored group overrides remain dormant and are not deleted;
- an existing historical row with no `useGlobal` field remains an active overlay for backward compatibility;
- `useGlobal=false`: global settings are the base and the stored sparse group overlay is recursively deep-merged over them;
- missing/`undefined` means inherit;
- `false`, `0`, and empty string are valid explicit overrides;
- plain objects merge recursively; arrays are atomic and a group array replaces the global array;
- dynamic config paths reject `__proto__`, `prototype`, and `constructor` segments.

The canonical implementation lives in `onebot-plugin-groupguard/src/config_effective.ts`. Both `configStateService.resolveGroupSettings()` and legacy `PluginState.getGroupSettings()` must resolve through the same effective-config implementation; the PluginState adapter is a compatibility bridge while old call sites remain.

### Migration compatibility

Historical SQLite group rows may contain full snapshots produced by older normalization behavior. The system must not guess that values equal to global defaults are safe to delete, because they may have been deliberate administrator overrides. Existing stored paths therefore remain explicit. New broad-form writes only compact newly introduced values that merely repeat the current global value.

Field inheritance is restored by deleting that exact override path. This is deliberately different from copying the current global value into every group: deletion means future global changes continue to propagate.

A `useGlobal=true` legacy row may contain dormant historical overrides. A single-field bulk `set-path` must neither erase nor silently reactivate those unrelated values. Such rows are skipped and reported when a safe single-field override cannot be created without changing dormant semantics. `restore-path`, by contrast, removes only its requested path and preserves every other dormant value.

### Admin API/UI model

The admin group endpoint exposes four views for one group: `global`, stored sparse `group`, runtime `effective`, and a leaf-level `sources` map (`global` or `group`).

The admin surface distinguishes three operations:

1. **restore field inheritance** — delete one group override path so that field follows global now and in the future;
2. **write explicit group override** — set one path to a fixed group value without replacing unrelated overrides;
3. **whole-group inheritance** — set `useGlobal=true`, temporarily making all stored group overrides dormant without deleting them.

These operations are intentionally separate because they have different persistence and future-propagation semantics.

## Target-file push pipeline

The target-file push feature spans two runtimes:

1. **Interface service** — monitors the configured Lanzou share, owns the remote directory baseline, detects added/replaced files, resolves a fresh direct URL, and calls GroupGuard.
2. **GroupGuard on SnowLuma** — authenticates the callback, downloads the target file locally, uploads it to QQ group files, reconciles the managed QQ directory, and removes local temp data.

### Data flow

```text
Lanzou share
  -> interface snapshot/diff
  -> target-file-push.v1 callback
  -> GroupGuard temp download
  -> SnowLuma upload_group_file
  -> persist returned new file_id as authoritative latest
  -> SnowLuma get_group_root_files
  -> delete_group_file for every other root file
  -> get_group_root_files again to verify one-file convergence
  -> local temp cleanup
```

For the current deployment, QQ group-file root `/` is an **exclusive managed directory** for this feature. No unrelated user files may be stored there while this ownership contract is active.

### Safety invariants

- GroupGuard never deletes an existing QQ group file before the replacement upload succeeds.
- The new upload's returned `file_id` is persisted as authoritative latest before any old-file deletion starts.
- A complete live QQ directory listing is the source of truth for reconciliation.
- Historical `pendingCleanup` records are compatibility/diagnostic state only; they do not prove what files still exist in QQ.
- After delete actions, GroupGuard re-lists the directory and records actual leftovers.
- A failed replacement upload leaves the existing QQ group directory untouched.
- Local target temp cleanup is independent from QQ group-file cleanup: the retryable current failed local file may remain while obsolete unreferenced local temp files are removed.
- Callbacks require a positive monotonic `source_revision`; stale revisions cannot download, upload, replace or delete files.
- Callback downloads reject URL credentials and private/special-use network destinations on the initial URL and every redirect hop.

### SnowLuma v1.12.4 host contract

`SnowLumaProfile` uses these verified OneBot actions:

- `upload_group_file(group_id, file, name, folder, upload_file)` -> returns `file_id`;
- `get_group_root_files(group_id)` for `/`;
- `get_group_files_by_folder(group_id, folder_id)` for a non-root folder;
- `delete_group_file(group_id, file_id)`.

SnowLuma's `GroupFileApi.list()` performs the underlying paginated `ListGroupFilesPage` loop internally until `isEnd`, so the OneBot list response is treated as complete.

### State ownership

`target-file-push-state.json` owns event/download retry and deduplication state.

`target-file-push-target-state.json` owns the latest successfully uploaded QQ file plus reconciliation diagnostics:

- authoritative `latest` upload record;
- observed leftovers in `pendingCleanup`;
- last reconciliation timestamp;
- last observed managed-file count;
- last reconciliation error.

The QQ directory itself remains authoritative for actual file existence.


## LOL patch notification routing and WebUI self-update

Patch notifications and group runtime settings have separate ownership. `lolPatchNotifyGroupIds` is a top-level operator allowlist. `LolPatchNotifier` first computes currently valid authorized groups, then intersects that set with the configured destination IDs. It never treats all licensed groups as implicit recipients.

SnowLuma self-update is a code-only pipeline:

```text
WebUI authenticated confirmation
  -> fixed GitHub Actions main-success discovery
  -> immutable groupguard-self-update-<commit> artifact
  -> ZIP path/type/size validation
  -> manifest exact-file-set + SHA-256 + build-info commit validation
  -> atomic dist/rollback rename
  -> worker exit code 75
  -> in-memory supervisor starts <workDir>/dist/snowluma-service.mjs
  -> worker ready IPC includes exact build commit
       |- matches -> mark complete and remove updater rollback dir
       `- mismatch/start failure/timeout -> restore previous dist and start rollback worker
```

The supervisor intentionally stays in the old process image while `dist` is replaced, so it can restore the previous files even when the newly written worker cannot start. The updater is enabled only when the current Node entry resolves exactly to the managed SnowLuma dist under the active work directory. Runtime config, SQLite/data, logs, credentials, and unrelated application directories are outside the replacement set.


## SBC interaction and service boundary

GroupGuard owns user intent, command validation, help, group configuration
and permissions, throttling, identifying the requester for local interaction
context, envelope integrity and OneBot delivery. lolapisevers owns all
business data acquisition, verification, calculations, freshness, caching,
snapshots and rendering. The WebUI test route uses the same delivery client
for lolapisevers-backed queries as the chat commands.

Battle commands map localized aliases to stable region, mode and view IDs in
the runtime plugin. It generates the image guidance from the primary command
spellings. The service attaches a bounded plain-text footer after its
business information. GroupGuard keeps the opaque list token in bounded
memory scoped by backend, group, user, player, region and mode. The request
carries no group or user ID. The list order and token validity remain server
responsibilities.

### Cross-repository responsibility matrix

| Feature and entry | Implemented evidence and dependency | Ownership assessment and impact | SBC correction and verification |
| --- | --- | --- | --- |
| Battle overview, list, time, match, rank, champions, performance and modes | GroupGuard intranet_battle_runtime_plugin.ts → service routers/groupguard_delivery.py → services/cross_query_service.py and services/battle_delivery.py | **High.** Released service parsed GroupGuard suffixes; renderer embedded help. Service already owns verified identity, list ordering and BDU analytics. | Typed intent, legacy translation at the route boundary, local aliases/help and bounded renderer annotations. Verify view and mode parity, context order/scope/expiry, identity and refusal. |
| Account restriction, 查封号 | intranet_query_runtime_plugin.ts → service get_lolban_service → lolban_service.py and api_parser_center.py | **High for diagnostics.** Active chat uses service calculations. WebUI tester directly read a raw compatibility endpoint or a configured provider and interpreted status. | Use validated delivery in runtime and WebUI. Preserve account attribute semantics, provider failover and login/punishment separation. Verify contract and diagnostic result. |
| Hextech augments, hero/build recommendation and shards | intranet_query_runtime_plugin.ts and intranet_shard_query_service.ts → aram_augments_service.py and shard_service.py | **Medium for diagnostics.** Runtime delegates hero lookup, recommendations, data sources and rendering. Augment diagnostics previously read a raw route. | Test through the same delivery client used by chat. Verify hero input, format and existing provider/snapshot tests. |
| Risk lookup and reporting | intranet_risk_runtime_plugin.ts → contact_risk_service.py and contact_risk_report_delivery.py | **High for diagnostics.** Chat already uses the shared query/report service. WebUI used a direct scammer-provider query and a placeholder local peer result. | Real service delivery for both diagnostics. Preserve service write authentication, idempotence, evidence and existing report permissions. Verify QQ and WeChat request mapping. |
| Configured dynamic lookup | intranet_dynamic_command_plugin.ts → dynamic_query_service.py | **Conforming.** GroupGuard owns trigger and input mapping. Service resolves configured providers, normalization and snapshots. | Preserve catalog and parameters. Verify existing dynamic tests. |
| ELE build lookup, retired hidden/video | ele_build_runtime_plugin.ts has its own build service; retired commands are excluded by the active registry | **Outside shared LoL query execution.** ELE is a separate build-resource integration. Retired capabilities are absent from service discovery. | Preserve existing ELE and retired-feature behavior. Verify ELE and retired-feature regressions. |
| Image, text, forwarded delivery and errors | groupguard_query_delivery_client.ts and intranet_query_service.ts → service query_delivery.py and image renderers | **Conforming core.** Existing envelope checks image size and SHA-256. A service fallback chooses a compatible representation. | Reuse the segment validator on both protocols. Reject wrong battle scope and redirects. Test each format, image digest and retryable failure. |
| Configuration, diagnostics and observability | GroupGuard query_api.ts, query_webui_facade.ts and query_delivery_observability.ts; service query admin and service_quality.py | **Medium.** App settings and platform delivery telemetry belong to GroupGuard; source settings and service stages belong to lolapisevers. | Keep config keys and precedence. Use typed delivery for admin tests; canonical correlation and route telemetry remain available. |
| Storage, caching and scheduling | GroupGuard uses in-memory list tokens; service cross_query_service.py, cross_snapshot_service.py and storage_governance.py own data state | **Conforming.** Data and snapshots are already shared across formats and providers. | Keep bounds, singleflight, freshness and retention. Keep annotation content out of persistent state and caches. Verify concurrent and historical paths. |
| Publication and update | self_update_service.ts and groupguard-build.yml; service V3 workflow, Release metadata and release_task_scheduler.py | **Conforming.** Different verified channels with a coordinated order. | Service first, then the successful main push artifact and normal plugins distribution. Verify direct forward selection and hashes. |

## Sales hosting

See sales/ARCHITECTURE.md for the isolated order store, SnowLuma routing, private delivery and Android receipt boundary.
