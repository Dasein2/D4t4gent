# D4t4gent reference

[项目首页](../README.md) · [HTTP API](#http-api) · [Charts](#charts-and-artifacts) · [Security](#security-model) · [Storage](#history-and-saved-connections) · [Testing](#testing)

## Chat attachments

In a connected session, use the paperclip, drop files into the conversation, or paste a screenshot into the question box. Write a question before sending. The console accepts up to four files per task, 5 MiB each and 8 MiB combined.

- **Static PNG, JPEG and WebP** can be previewed before sending. The selected model receives the image during this task, including tool rounds and clarifications. Its provider may retain requests under its own policy. D4t4gent keeps the file description in history. Attach the image again to inspect it in another task.
- **CSV and XLSX** use the first populated row as column names. Each visible nonempty worksheet becomes a session result with a source filename and sheet name. View the rows in the evidence panel and use them in follow-up questions. Imported values are subject to the configured column masking rules. The model sees a schema summary first and may request values through the normal result tools.
- Use distinct headers, export formulas as values, and remove workbook macros and external links. Each file can contain up to 8 visible worksheets, 100 columns per sheet, 50,000 data rows and 200,000 cells overall. See the [workspace limits and lifecycle](architecture-v2/workspace-design.md).

The console reads `image_input` from the session. Managed channels use their model's image input setting. For a custom endpoint configured through the environment, enable `DATA_AGENT_MODEL_IMAGE_INPUT=1` only after confirming that the gateway and model both support images. Text-only models can still analyze uploaded tables.

## Account login and private connections

Enable account mode in `.env` (or `.env.prod` for Docker Compose):

```dotenv
DATA_AGENT_REQUIRE_AUTH=1
DATA_AGENT_ADMIN_PASSWORD=<unique password, at least 8 characters>
DATA_AGENT_PROFILE_SECRET_KEY=<random stable key, e.g. generated with openssl rand -hex 32>
```

1. Start the service once and sign in as **admin**. The bootstrap password only initializes a new
   account store. Afterward, remove `DATA_AGENT_ADMIN_PASSWORD` from the deployment and keep
   `DATA_AGENT_REQUIRE_AUTH=1`. Changing the environment password does not reset the account.
2. Build with `npm run build`, then use `npm run account -- add alice` or
   `npm run account -- reset alice`. Pass the new password via stdin, not as a command-line argument.
   For example, in Bash:

   ```bash
   read -rsp 'Password: ' pw
   printf '%s\n' "$pw" | npm run account -- add alice
   unset pw
   ```

   Append `--env-file .env.prod` if the running service uses that file. With Compose, pipe the password
   to `docker compose exec -T data-agent npm run account -- add alice` instead, so the CLI uses the
   same volume. Resetting a password revokes existing logins without deleting the account's data.
3. Open **添加数据库连接**, select an engine or import a URL, then click **保存并连接**.
   The adjacent menu contains **仅保存** and **仅连接，不保存**. See [数据库连接与生产保护](database-connections.md).
   The server encrypts the full profile, including the database password, TLS and SSH private keys,
   passphrases and hop passwords. Credentials aren't returned by the API or saved in browser storage.
   Open a saved session and click **恢复分析** to reconnect using its linked profile, regardless of
   what is currently in the connection form. If the profile was deleted, the target changed, or it
   was never linked, select or enter the original connection and use **恢复分析**.

Use HTTPS for network access. Cookies are HttpOnly, SameSite=Strict and expire after seven days.
Production enables Secure cookies by default; keep that enabled behind an HTTPS reverse proxy,
forward the original `Host` header and restrict direct access to the backend port. Login rate limits
are applied per peer IP; clients behind a proxy share its limit. Back up the data directory
(including `accounts.db` and `connections.json`) and keep the encryption key separately and stable.
Losing the key means re-entering saved connection credentials. Global model settings are admin-only;
accounts can select from the configured models. Give accounts only the database/network access they need.

Account mode ignores bearer tokens and `X-Caller-Id` for authentication and ownership. Existing bearer
and browser profiles/history are not automatically imported or assigned to an account. Back up legacy
storage and re-save connections after signing in. With account mode disabled, legacy bearer/open mode
remains available; production requires account mode or a bearer token.

## HTTP API

In account mode, `POST /v1/auth/login` accepts `{username, password}` and sets a session cookie;
`GET /v1/auth/status` reports the current login and `POST /v1/auth/logout` revokes it. Other `/v1` routes
require the cookie. In legacy mode, those routes use `Authorization: Bearer $DATA_AGENT_API_TOKEN`
when configured; `X-Caller-Id` scopes legacy ownership (default: a hash of the token).

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/healthz` | process liveness, active model and feature flags |
| GET | `/readyz` | model configuration readiness (200 or 503), without a live inference |
| GET | `/v1/capabilities` | engines, tool names, budgets, limits |
| GET | `/v1/engines` | declared engine profiles (port, protocol, dialect, capability flags) |
| GET | `/v1/model` | effective model settings, where each value comes from, credential readiness |
| PUT | `/v1/model` | override model settings (write-only `apiKey`); refused unless `DATA_AGENT_ALLOW_MODEL_EDIT` |
| DELETE | `/v1/model` | drop all console overrides and rebuild from the environment |
| POST | `/v1/model/test` | send one 16-token completion through the active handle and report latency/HTTP status |
| GET | `/v1/tools` | complete tool catalogue; `?session_id=…` returns the active tools of an owned live session |
| POST | `/v1/connections/test` | open a connection, report capabilities, close it |
| POST | `/v1/connections/scopes` | list databases with `databases: true` or schemas in the selected PostgreSQL database, without starting a session |
| POST | `/v1/connections/test-ssh` | test pinned jump hosts and TCP forwarding without a database login |
| POST | `/v1/connections/host-key` | read an unconfirmed jump host's key (`{connection}` or `{profile, credentials}`); `pin` stores the confirmed one |
| GET | `/v1/connections` or `/v1/connections/profiles` | caller's saved connections (credentials redacted) and secret-storage availability |
| PUT | `/v1/connections/profiles/{name}` | save/replace `{connection, rememberSecret, session_id?}`; in account mode credentials are always encrypted and saved |
| DELETE | `/v1/connections/profiles/{name}` | delete a saved connection |
| POST | `/v1/sessions` | create a pinned session (one DB connection + one SSH chain) |
| GET | `/v1/sessions` | list the caller's live and historical sessions |
| GET | `/v1/sessions/{id}` | session snapshot (capabilities, budgets, datasets, tasks) |
| DELETE | `/v1/sessions/{id}` | close session and its tunnel; `?purge=true` also deletes its history, results and artifacts |
| POST | `/v1/sessions/{id}/reconnect` | resume using the linked profile (no body), or provide the original connection explicitly |
| POST | `/v1/sessions/{id}/title` | name the session from its own conversation (works for live and saved sessions) |
| GET | `/v1/sessions/{id}/tasks` | saved tasks, including final/partial answers and errors |
| GET | `/v1/sessions/{id}/results` | result metadata for the session |
| POST | `/v1/sessions/{id}/tasks` | submit an analysis goal; queued if running, refused while awaiting clarification |
| POST | `/v1/sessions/{id}/tasks/attachments` | submit a question with files to an idle session using [the attachment contract](architecture-v2/tool-contracts.md) |
| GET | `/v1/sessions/{id}/workspace` | V2 workspace metadata for an authorized session |
| GET | `/v1/sessions/{id}/canvases` | list session canvases when enabled |
| GET | `/v1/tasks/{id}/presentation` | read the task’s saved presentation |
| POST | `/v1/tasks/{id}/interaction` | submit a versioned action under the [presentation protocol](architecture-v2/presentation-protocol.md) |
| GET | `/v1/tasks/{id}/activity` | task activity with compacted deltas |
| GET | `/v1/tasks/{id}` | task state: `queued/running/waiting_for_user/succeeded/failed/cancelled/incomplete` |
| GET | `/v1/tasks/{id}/events` | SSE stream (resumable with `Last-Event-ID`) |
| POST | `/v1/tasks/{id}/answer` | answer a pending clarification: `{question_id, option_id}` or `{question_id, text}`. Visual plans use `{question_id, visualization}` |
| POST | `/v1/tasks/{id}/cancel` | cancel a queued, running or waiting task |
| POST | `/v1/tasks/{id}/steer` | inject an instruction into a running task; not a clarification answer |
| GET | `/v1/results/{id}` | paged rows: `?offset=0&limit=50` |
| GET | `/v1/results/{id}/data.csv` | streamed CSV export (truncated results are named `-partial`) |
| GET | `/v1/sessions/{id}/artifacts` | chart artifacts produced in the session |
| GET | `/v1/artifacts/{id}` | one artifact: spec, long-format data snapshot, compiled ECharts option, summary |
| GET | `/v1/artifacts/{id}/data.csv` | CSV export of the snapshot (audited) |
| GET | `/v1/artifacts/{id}/ref?ref=…` | resolve a URL-encoded value reference to the exact snapshot row and source SQL |
| GET | `/vendor/echarts.min.js` | vendored ECharts used by the console (7-day cache) |

### Example with an existing profile

Use a token-mode service and a saved profile named `analytics` with credentials. Set `TOKEN` in the client environment. In account mode use a login cookie and the service origin instead. Keep connection secrets out of shell history.

```bash
BASE=http://127.0.0.1:8787
curl -fsS "$BASE/v1/sessions" -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"profile":"analytics"}'
```

Set `SID` to the returned session ID. Adjust the goal to the available data.

```bash
curl -fsS "$BASE/v1/sessions/$SID/tasks" -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"goal":"按月统计去年已支付订单数"}'
```

Set `TID` to the returned `task.id`. Follow events until `task_finished`.

```bash
curl -fsSN "$BASE/v1/tasks/$TID/events" -H "Authorization: Bearer $TOKEN"
```

### Event stream

SSE frame shape (`event:` mirrors `data.type`):

```json
{ "seq": 12, "id": "task_ab12:12", "task_id": "task_ab12",
  "type": "tool_finished", "at": "2025-03-01T10:00:00.000Z",
  "data": { "tool": "query_execute", "is_error": false, "duration_ms": 41,
            "details": { "result_id": "res_…", "row_count": 240, "truncated": "none" } } }
```

Common event types include `task_queued`, `task_started`, `turn_started`, `message_delta`, `reasoning_delta`,
`tool_started`, `tool_finished`, `usage`, `retry`, `context_compacting`, `context_compacted`,
`notice`, `ui_message`, `question_asked`, `question_answered`, `answer_ready`, `task_finished`.

`context_usage` is Pi’s estimate of the current model context, not cumulative token usage.
Automatic compaction summarizes older messages without deleting the transcript. `context_compacted`
reports whether compaction completed or was aborted; its token estimate may be unknown until the
next model response reports usage.

`answer_ready` carries a completed, non-tool assistant response (`{answer}`), before final evidence
bookkeeping. It is not emitted for intermediate query previews and is not a terminal task state;
clients must still process `task_finished` for the authoritative status, partial/failure label and evidence.

`succeeded` requires a complete, non-empty final assistant answer. A final model error is `failed`
(`MODEL_ERROR`); a token limit, missing final answer, turn limit or interrupted execution is
`incomplete`, with a reason code and any partial answer retained. User cancellation is `cancelled`;
wall-clock timeout is `failed`. A temporary model/tool error followed by a complete answer can still
succeed. Every queued task keeps its own `max_turns`.

The console reconnects interrupted streams with `Last-Event-ID`, suppresses duplicates and polls
task state between retries so a missed terminal event does not leave the controls stuck. Loading a
historical session also resumes an active task's progress. A per-question status card appears before
the submit request returns, displays event-backed stages and elapsed execution time, pauses while
waiting for a user choice, and exposes cancellation. Long queries show an explicit waiting message,
not invented percentages. Stream outages retain the task reservation and offer recovery; they do
not turn a running analysis into a failed task. Polling also restores pending clarification cards.

Tool declarations depend on session capabilities and task state. Opting into visual planning adds an explicit confirmation step before executing the proposed plan.
The model uses the conversation and supplied business context first, then targeted
metadata reads and bounded samples when needed to understand the available data. A clear request
proceeds directly. Once there is enough context to identify a material business choice that evidence
cannot settle, the model proactively calls `ask_user` before analysis that depends on that choice.
Questions explain the impact and offer grounded choices when known; “Other / add details” accepts
free-text corrections through the main message input. Selecting it does not answer or resume the
task until text is sent. The model can ask about an unresolved choice immediately.

Each question settles the current Pi run and enters `waiting_for_user`; no other tool in that turn
executes. After a reply, analysis continues with the context already gathered rather than restarting
discovery. A later, newly discovered material ambiguity can prompt another question. API clients
read the pending question from `question_asked` or the last entry in `task.clarifications`. A reply
requires the current question ID; duplicate or stale replies cannot resume the task again. The task
continues in the same session under its original ID and cumulative budgets. `execution_ms` excludes
user wait time, which is tracked separately in `waiting_ms`. A task can ask up to eight questions,
one at a time. New tasks require `max_turns >= 1`; asking a question requires at least two model
turns left in the task budget. Each wait expires after 15 minutes or the
configured session TTL, whichever is shorter.
Waiting reserves the conversation, so queued work runs after the waiting task. Closing the session
cancels a pending task. On restart, any remaining pending tasks become `incomplete` and retain
their clarification history. Each clarification applies to its analysis task.

The model is instructed to answer only the requested scope, stop once sufficient evidence and
material correctness checks are available, and avoid unsolicited recommendations or extra analyses.
A value question leads with the number/unit/window; a comparison or distribution uses a compact
chart/table; causal claims are limited by available evidence. Detailed reports and SQL are provided
when explicitly requested. These are model instructions, not a guarantee of model compliance.

Each question groups intermediate text, tool cards, retries and notices into one execution-process
disclosure, collapsed by default during execution and again on completion. The completed answer is
placed before technical history. Fenced SQL in an answer is moved to a collapsed SQL disclosure,
without hiding prose or important caveats. Saved results have a separate collapsed data-evidence
entry to inspect rows, SQL and execution time. The final answer, charts and terminal error remain outside. The summary shows intermediate message
count, distinct tool calls and elapsed execution time, with retry/tool-error counts. SSE text deltas
are not counted as separate messages and hidden reasoning is never included. Plain answers without
intermediate content do not show an empty disclosure. Historical details load only when expanded via
`GET /v1/tasks/:id/activity` (owner-authorized, compacted deltas); reopening the fold preserves its DOM.
Old retained event histories receive optional summary metadata when first listed. Deleted or missing
history cannot be reconstructed from the final answer alone.

## Experience acceptance

`npm run eval:experience -- --env-file .env.e2e --pi-provider <provider> --pi-model <model>` runs four synthetic scenarios (value,
distribution/chart, evidence-grounded clarification and causal limits) with the configured real model
against a fresh isolated PGlite database. It writes `.tmp/answer-experience-eval.json` with answers,
questions, SQL, tool counts and answer-ready/execution timings, then removes its temporary data.
It never opens production connections or changes the application default. Pi overrides use the chosen
channel’s own endpoint and credentials, not the environment model key. Use `--case clarification`
to rerun a single scenario. A blocked model channel stops the run; a blocked channel or failed smoke
check returns a nonzero exit code. Review answer quality manually; these
timings exclude browser rendering and are not a before/after production benchmark. See
[experience acceptance](analysis-experience-acceptance.md) for checks and current limitations.

## Agent tools

The tool catalogue depends on the selected engine, enabled features and task state. Check `GET /v1/tools?session_id=…` for the live session and the [V2 tool contracts](architecture-v2/tool-contracts.md) for workspace, analysis and presentation operations. The following names describe the classic registration.

- Clarify: `ask_user`. When a choice maps to an observed field, its optional `field_ref` (e.g. `orders.paid_at`) accompanies the selected option on resume. Free-text replies do not inherit a field.
- Discover: `session_info`, `catalog_search`, `catalog_overview`, `object_describe(objects)` (1–20 relations), `data_profile`. For relationships among specific tables, pass `objects` (1–20 names with optional schemas) to `catalog_overview` instead of sampling a schema. Declared foreign keys are distinguished from inferred name matches; neither proves a JOIN is one-to-one.
- Source read: `query_explain`, `query_execute` (`dry_run`, opt-in `reuse`).
- Saved rows: `result_read` (`mode: "rows"` for paging/projection, `"summary"` for statistics), `result_compute` (structured computation) and `result_transform` (local SQL over `source: {kind: "result" | "snapshot", id}`).
- Local snapshots: `snapshot_create`, `snapshot_list`, `snapshot_drop`.
- BI evidence: `chart_create`.
- Analysis scope and evidence checks: `analysis_plan`, `analysis_review`.
- Analysis diagrams: `erd_create` (PostgreSQL and MySQL), `analysis_diagram` (saved evidence).
- Controlled workspace: `dataset_create`, `dataset_list`, `dataset_drop`.
- Task and chart management: `job_get`, `job_cancel`, `chart_list`, `chart_archive`, `chart_revise`.

Authorization and query budgets apply to each call. A separate database workspace can be provisioned for session-owned datasets. Prefer a local transformation of saved rows for follow-up questions. See [tool routing evaluation](tool-routing-eval.md).

## Charts and artifacts

Open the actions below a reply to inspect Pi turns and tool outcomes, compare planned and
executed metric definitions, review elapsed time, or download an evidence-linked brief. These
task reports use saved events and results without rerunning queries or calling the model.
Incomplete histories retain the available steps and mark time without recorded boundaries as
unattributed. Reports include public actions and reasoning settings only. Online references
open the original evidence. The offline brief retains the referenced values and their units
as stated in the answer.

Archify still renders catalog ERDs and the lineage of saved results and charts. ERDs
accept up to 15 objects, up to 250 columns total, with optional one-hop expansion of outgoing
declared foreign keys. Diagram HTML is saved with private session artifacts and opened in a
sandboxed viewer. For a shared asset, the owner must still have access and the artifact must
match its current version. Regenerate older shared files without a version from authorized
sources. The pinned runtime is packaged in the Docker image and needs no browser on the server.

`chart_create(result_id, type, …)` turns an executed result into an immutable artifact. It does not
run SQL and it cannot aggregate: the numbers must already be grouped by the query (`GROUP BY`), so the
snapshot and the SQL that produced it stay the same evidence. Types are `bar`, `line`, `area`,
`heatmap`, `table`, `pie`, `donut`, `scatter` and `kpi`. `series` splits a cartesian chart into
grouped series; stacking/percentage mode and value sorting must be explicit. A bar/line artifact also stores
the alternative figure type so the console can switch between them without another model call.

The saved record includes these fields.

- `spec`: what was asked for (fields, explicit axis order, formats). Versioned by `SPEC_VERSION`.
- `data`: the long-format snapshot (columns with roles `x`/`y`/`series`/`value`, rows, `row_key`).
- `compiled`: the ECharts option produced by the server compiler, plus `COMPILER_VERSION` and
  `ECHARTS_VERSION`. The console adapts the visible range to the chart's display size without
  modifying this saved option.
- `summary`: shape, cell/point count, missing combinations, colour clipping, top values and the
  `art_…#cell[field=value]` refs a report should quote instead of retyping numbers. Click a reference
  in the console to inspect its exact value, row and source SQL. Numeric strings retain their original
  precision when resolved; only chart coordinates use JavaScript floating-point numbers.

The compiler rejects ungrouped duplicates (`CHART_DUPLICATE_CELL`), non-numeric
value columns (`CHART_VALUE_NOT_NUMERIC`), truncated results (`CHART_RESULT_TRUNCATED`), unknown or
ambiguous fields, a multi-label categorical axis without `order`/`sort` (`CHART_ORDER_REQUIRED`), and
row/cell caps (`DATA_AGENT_MAX_CHART_ROWS`, `DATA_AGENT_MAX_CHART_CELLS`). Missing combinations are
reported (`missing`) and drawn as gaps, never as zero. Artifacts are deduplicated per session by
`spec_hash` + `result_id`, and capped per task by `DATA_AGENT_MAX_ARTIFACTS_PER_TASK`.

When categories don't fit, the console adds independent horizontal and/or vertical sliders. Dense
scatter plots offer both sliders for zooming into a region. Drag the slider window to browse and its
ends to resize the window. Heatmaps also offer **展开全图** (scroll the complete matrix) and
**显示格内数值** (toggle cell labels), including for previously saved charts. These controls do
not run SQL, rewrite the artifact, or change the data, CSV, or artifact limits.

Downloads and figure-type switching are console actions on the stored artifact: CSV and
streamed result export requests are audited to `data/audit/exports.ndjson`. SVG comes from the ECharts
instance, and PNG is drawn off-screen with the canvas renderer. Both images show the current view. The audit records export requests, not proof that the client finished downloading. SVG/PNG
exports run locally in the browser; the console first records an authenticated export-action request
in the same audit (not proof of successful file delivery).

## Security model

| Layer | What it guarantees |
| --- | --- |
| Database account | Only `SELECT` on source; no DDL/DML on source objects |
| Read-only proof | PG uses a separate `BEGIN TRANSACTION READ ONLY` per query, with `SET LOCAL statement_timeout` and rollback/commit before returning to idle; MySQL uses `START TRANSACTION READ ONLY` pinned for the session; Doris/StarRocks have no read-only transaction, so `SHOW GRANTS` must prove the account cannot write (`read_only_proof = grants`), otherwise the connection is refused with `READONLY_UNVERIFIED` unless `allowWeakReadOnly: true` explicitly accepts `service_only` |
| SQL guard | Single statement, allowed leading verbs, denied keywords/functions, block-comment and dollar-quote aware, no `SELECT INTO`, no `FOR UPDATE/SHARE`, no file access |
| Workspace isolation | Session registries record dataset ownership; listing/deletion require this session's successful creation record. A shared workspace object or matching `ds_*` name alone grants no deletion rights. Conflicting names are refused; failed CREATE cleanup never drops an uncertain object. |
| Production policy | Undeclared environment = `production`; production workspaces are views-only |
| Network | SSH hops require pinned SHA256 host fingerprints (fail closed); DB TLS verify modes; cloud metadata IPs always blocked |
| Budgets | `min(caller budget, service ceiling)` for turns, queries, wall clock, result rows/bytes, datasets |
| Audit | Every session and query decision appended to `data/audit/{session}.ndjson` |

Session credentials are held in memory. After restart, callers can send the original connection
configuration to `/v1/sessions/{id}/reconnect`, reference a saved profile, or omit the body for a
session already linked to a saved profile with credentials. The engine,
host, port, database, user, environment and workspace must match the original session. Reconnection
restores conversation context and dataset registry; it opens a fresh database connection and resets
its query budget. Interrupted SQL and tasks are never replayed automatically.

### Connection-level SQL timeout

In the connection dialog, **单条 SQL 超时** defaults to **自动**. **手动设置** accepts
1–3600 seconds (API: `connection.queryTimeoutMs`, 1000–3600000 ms). Save the profile,
then create/reconnect a session; a running session keeps its original policy. Credentials
are preserved when editing only this setting on a saved profile. Test Connection and session
details expose the effective value, detected server setting, fallback source and any caps.

Auto mode reads the actual session setting at connect time: PostgreSQL `statement_timeout`
(milliseconds / PostgreSQL units), MySQL `max_execution_time` (ms), Doris/StarRocks
`query_timeout` (seconds). Probes read settings only: no performance benchmark, source scan,
server/global setting changes, or automatic retry with a larger timeout. Unsupported settings,
permission failures and malformed values are shown as `unavailable`, not invented defaults.
A detected zero means no server limit, not unlimited agent execution. In those cases, auto
mode falls back to 300 s for Doris/StarRocks and `DATA_AGENT_QUERY_TIMEOUT_MS` (default 60 s)
for PostgreSQL/MySQL. These are safety defaults, not a claim about database capacity.

The effective limit is the minimum of the selected/auto value, a detected positive server
limit, `DATA_AGENT_MAX_QUERY_TIMEOUT_MS` (default 600000 ms), and the task wall-clock limit
(`DATA_AGENT_TASK_TIMEOUT_MS`, default 900000 ms). The task may have less time remaining
when a query starts. PostgreSQL per-statement settings never increase the detected role/session
limit. Preflight remains bounded to at most 5 s; metadata has its own bounded operations.

For a saved-profile request, top-level `queryTimeoutMs: <milliseconds>` overrides only this
policy for testing/connecting/saving; `queryTimeoutMs: null` restores auto mode. Omit the field
to retain the profile policy. The SQL/model tools cannot increase the limit. Reconnect to
re-read settings after a DBA changes them. A larger limit does **not** fix missing partition
filters, server overload or slow SQL.

MySQL, Doris and StarRocks use statement-only `KILL QUERY <connection id>` without falling back
to a connection kill. Stopping an analysis does not close its database session; if no SQL is active
on the pinned connection, no cancellation command is dispatched there. A genuinely lost connection
still reports `SESSION_UNAVAILABLE` and can be recovered with **恢复分析**.

## Model configuration

See the [model management guide](model-management.md) for channel setup, protocols, credential storage and session overrides.

`DATA_AGENT_MODEL_THINKING=off|minimal|low|medium|high|xhigh|max` is passed to the SDK. Custom
endpoint metadata also enables reasoning when the setting is not `off`; use `off` for endpoints
without reasoning support. Built-in model metadata determines the supported levels for built-in
providers, and pi clamps a level the selected model does not serve — `xhigh` and `max` exist for the
families that do (the same set pi's own `defaultThinkingLevel` accepts).
`DATA_AGENT_MODEL_REASONING` (default `env`) turns the declared thinking capability on or off
independently, for a model that accepts a high level but rejects reasoning parameters.

## History and saved connections

History is persisted under the configured `DATA_AGENT_DATA_DIR` (default `data/`):

- `history/sessions/*.json`: caller ownership, connection identity digest and session snapshots.
- `history/tasks/*.json`: task states, answers, errors and result handles.
- `history/events/*.ndjson`: task event streams; SSE keeps the most recent 5,000 events in memory.
- `conversations/{session_id}/*.jsonl`: pi conversation context for explicit reconnection.
- `artifacts/objects/{artifact_id}.json`: immutable chart artifacts; `artifacts/index/*.json` is the
  per-session index (rebuildable from the objects).
- `audit/exports.ndjson`: one line per CSV export (artifact or result), with caller, session and whether
  the result was truncated.
- `connections.json`: server-side profiles (fully encrypted for account-owned profiles).
- `accounts.db`: account IDs, scrypt password hashes, and hashed login session tokens (account mode).

Closing/expiring a session releases its connection and preserves its history/results. Restart marks
previously queued/running tasks `incomplete` with `SERVICE_RESTARTED`, retains partial answers and
repairs missing terminal events. Historical APIs enforce the same caller ownership as live APIs.

**Session titles.** `POST /v1/sessions/{id}/title` asks the model for a short name based on the
conversation and stores it in the session snapshot (`title`). A live session uses its own handle; a
saved session uses the active model over its persisted goals and answers, so naming never reopens the
database connection. The prompt contains a bounded transcript (user turns and reply openings, no tool
calls/results), so title cost does not grow with session length. The console exposes the same action
as **生成标题** next to the chat heading and shows the title in the history selector.
Existing results from versions without a persisted ownership record cannot be recovered by guessing
their session ID. The service uses single-process storage. Set `DATA_AGENT_RETENTION_DAYS` for automatic cleanup and rotate audit logs separately.
Back up the data directory and avoid sharing it between concurrent service instances.

In legacy mode, non-secret server profiles remain available after clearing browser storage
(re-enter the API token if required). To opt into storing database
passwords or SSH credentials, set a stable `DATA_AGENT_PROFILE_SECRET_KEY`, restart and select
**连同密码一起保存**. Secrets use AES-256-GCM; API responses never return decrypted values. Without
the key only non-secret configuration can be saved. Keep the key across restarts; changing it makes
old encrypted secrets unreadable. Unchecking the option and saving removes stored credentials.

For SSH private-key authentication, open **隧道与代理**, choose **私钥**, and
use **选择密钥文件…** (or paste its contents). OpenSSH and PEM private keys are supported, including
extensionless `id_ed25519` / `id_rsa` files; `.pub` public keys and PuTTY `.ppk` files are not.
Encrypted keys also need their passphrase. The browser reads the selected file locally; it does not
scan `~/.ssh`, store the key in browser storage, or send it merely because a file was selected.
Testing/connecting sends the key to the service. Account mode encrypts it on save; legacy mode
requires the explicit credential opt-in described above.

The SSH **host key** is separate from that private key: the private key proves who you are, the host
key proves which server you reached. Like `ssh` and `ssh-keyscan`, the console does not ask you to
type a fingerprint in advance. Leave **主机密钥指纹** empty and click **测试连接** (or **获取指纹**):
the service performs the SSH handshake without sending any credential, shows the fingerprint it read,
and pins it only after you confirm — then stores it in the selected profile. Later connections verify
the pinned key automatically; if the server ever presents a different one the connection is refused
with `SSH_HOST_KEY_MISMATCH` (409) and both fingerprints, instead of silently accepting it.
After a rebuild or host replacement, click **获取指纹** on that profile: it re-reads the key the
server presents now, shows `已保存` next to the new one, and replaces the pin only when you confirm.
An unchanged key is reported as `指纹未变` without asking again, so the button is safe to press.

Session creation, connection tests and reconnection also accept
`{ "profile": "saved-name", "credentials": { "password": "optional override", "ssh": [] } }`.
Credential overrides apply only to that request unless saving a profile. In legacy mode, browser
profiles are migrated only when explicitly saved; their local copy is removed after a successful save.

## Result storage

`data/results/{result_id}.ndjson` + `.meta.json`. The first N rows are duplicated into the metadata so
previews never touch disk. Parquet export is intentionally left as an interface, not an implementation.
Failed/cancelled query metadata remains available for diagnosis; reading its rows returns
`RESULT_FAILED` rather than presenting a partial/empty result as a successful query. A full export is
streamed in one forward pass (`iterateRows`), never paged from the start, so memory stays bounded and a
truncated result is labelled `-partial` with an `x-result-truncated` header.

## Testing

```bash
npm test                        # guard + driver/runtime/history/HTTP/SSE regressions; no external model calls
npm run check                   # tsc --noEmit
npm run build                   # dist/
npm run sync:vendor             # copy node_modules/echarts into web/vendor/
npm run smoke                   # boots src/ and exercises the HTTP endpoints
bash scripts/smoke-http.sh dist # same against the compiled build
npm run test:integration:local   # PGlite wire-protocol tests; uses a free port and cleans up child processes
bash scripts/e2e.sh             # full path: real model + Postgres + SSE + dataset
bash scripts/e2e.sh mysql       # same against the docker MySQL
```

Docker-based conformance for both engines:

```bash
docker compose -f docker-compose.test.yml up -d
printf 'DATA_AGENT_TEST_PG=postgres://ro_analyst:ro@127.0.0.1:55433/analytics?workspace=analysis_ws\nDATA_AGENT_TEST_MYSQL=mysql://ro_analyst:ro@127.0.0.1:53306/analytics?workspace=analysis_ws\n' > tests/.env.test
npm run test:integration
```

`tests/.env.test` exists because a Node binary on another OS (WSL → Windows `node.exe`) does not
inherit shell variables. The integration suite verifies capabilities, SELECT + result paging, write
rejection (guard + database), dataset create/query/drop, the production views-only rule, EXPLAIN and
query budgets, plus cancellation through the control connection on both engines.

The local PGlite runner skips PostgreSQL control-connection cancellation: PGlite multiplexes one
backend and cannot exercise concurrent cancellation. Run `npm run test:integration` with
`DATA_AGENT_TEST_PG` pointing to a real PostgreSQL instance to cover that case. MySQL conformance
runs when `DATA_AGENT_TEST_MYSQL` is configured. The local runner has startup and test deadlines;
it does not rewrite `tests/.env.test`.

`scripts/e2e.sh` is the end-to-end proof: PGlite as the analysed database, `.env.e2e` for the model,
a multi-step goal, then an assertion-friendly dump of the SSE tool trace, the task status and the
final answer (the task record exposes `answer`, so polling clients do not have to reassemble deltas).

The first-phase acceptance results and coverage boundaries are recorded in
[docs/phase1-acceptance.md](phase1-acceptance.md).
