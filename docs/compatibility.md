# Compatibility and operational limits

WakaCode targets the OpenCode 2.6.6 server plugin SDK. Both the TUI and Desktop submit their work to this server; tracking is deliberately server-side rather than implemented twice. The TSX TUI and Desktop (GUI contract 1.22) displays consume the read-only wakacode.status RPC. Project time covers all recorded history. WakaTime uses the project filter on `all_time_since_today`; Wakapi uses the matching project in `stats/all_time`. A backend that denies read access cannot supply this total. Model rankings are local to this tracker run, not historical rankings.

## Native API delivery

- Default destination: `https://api.wakatime.com/api/v1`; a configured Wakapi `/api` base is also accepted.
- Basic authentication with the API key, HTTPS (loopback HTTP for development), no automatic redirects, bulk writes of at most 25 records.
- Per-item responses acknowledge successful entries; temporary failures and ambiguous responses are retained and retried. Explicit invalid-item responses may be discarded with a warning. Network retries cannot guarantee exactly-once delivery across the remote acceptance/local acknowledgement boundary.
- The local outbox is under `~/.wakatime/wakacode/` (or the configured WakaTime home), with metadata-only payloads, a per-policy namespace, and a process ownership lock. After an abrupt termination, WakaCode automatically recovers a lock when its recorded process is demonstrably dead. Recovery preserves queued heartbeats and delivery receipts. Locks with live or unverifiable owners are not removed. If recovery is blocked by a malformed lock, inspect its owner and remove only `owner.lock` after verifying no server is using the spool. Use a local filesystem with hard links and a shared PID and network namespace. Do not share the spool between machines or isolated containers. Recovery briefly binds a namespace-specific loopback port to serialize competing restarts. If the port is busy, startup retries without removing the lock. Changing credentials, machine name or privacy policy isolates older records; they are not automatically migrated.
- `offline = false` uses only an in-memory queue; records may be lost on shutdown. Durable mode limits pending records and deduplication receipts; old receipts expire. Recovery is not a guarantee against disk or OS failure.

## Activity window

A session is active while it runs, and heartbeats are sent once per `heartbeat_frequency`. Waiting on a permission prompt or a question pauses it. Without new events, a running session stops counting after 5 minutes or twice `heartbeat_frequency`, whichever is longer. Two cases count for up to 2 hours with no events:
- a tool call that is still executing, such as a long build or test run;
- background work (`experimental.job.updated`): shells, Code Mode, images and videos moved to the background or started in the background. These count even after the turn ends, until the job finishes.

Background subagents report through their own sessions. Persistent processes such as dev servers don't count.

## Configuration scope

Plugin `options` in `opencode.json`, when present, replace `~/.wakatime.cfg` and `WAKATIME_API_KEY` entirely. They use the same setting names (except `import_cfg`). `api_key` is required. Unknown names are rejected rather than ignored. Supported settings include `api_key`, `api_url`, `import_cfg`, `hostname`, `heartbeat_frequency` (minutes), `offline`, `debug`, `subscription_plan`, `include`, `exclude`, `hide_file_names`, `hide_project_names`, `hide_branch_names`, `exclude_unknown_project`, `project_from_git_remote`, and project mapping. Regex matching follows JavaScript syntax. Built-in sensitive-path exclusions apply independently of user patterns. Unsafe or unsupported privacy switches may disable the integration. The plugin reads configuration when the shared coordinator starts, not for each event; fully unload and reload the plugin after editing the file. The current server process is the tracking scope. Runtime code updates may require a background service restart because the shared coordinator survives plugin reloads. Let active requests finish and queued heartbeats drain before restarting.

This is a native implementation of the main WakaTime plugin heartbeat workflow, not a drop-in port of every CLI flag or WakaTime dashboard endpoint. No CLI-specific offline database migration, historical transcript replay, external durations, OAuth dashboard reads, proxy customization, or insecure TLS override is provided. Language/dependency recognition is limited, and no token estimator or independent price table is used. WakaTime estimates AI costs from model and token metadata; its heartbeat API does not accept an explicit USD cost.

WakaCode optionally consumes resolved model metadata from provider plugins running in the same OpenCode server process. Provider plugins own request/response inspection and attribution; WakaCode registers no HTTP hooks. For example, [OpenOR](https://github.com/dtvnpoc/openor) resolves OmniRoute combos. If no unique provider resolver is available, the requested model is recorded. The activity displays show `model (provider)` when known; provider labels remain local metadata, while the actual model identifier is sent in the heartbeat for pricing compatibility.

### Optional provider integration

OpenCode 2.6.6 loads server plugins into the same JavaScript runtime. Cooperating plugins can register synchronous resolvers in `globalThis[Symbol.for('opencode.resolved-models.v1')]`, a `Map<string, Set<RouteResolver>>` keyed by `JSON.stringify([providerID, location.directory, location.workspaceID ?? null])`. Each resolver receives `{sessionID, messageID, eventID, model: {providerID, id}, agent, started, firstOutput, ended}`; timestamps are epoch milliseconds. It returns `{model: string, provider?: string}` or `undefined`, and must be idempotent for the same completed event. Remove the registration during plugin cleanup. This is an optional inter-plugin convention, not an official OpenCode API; see `src/model-route.ts` for the consumer. No prompts, source code, gateway credentials, or historical gateway logs are collected by WakaCode. This improves model attribution for new activity, not historical records or exact billing.

## Verification

The focused tests cover configuration, event processing, transport responses, offline recovery, and shared plugin lifecycle. The full check is `npm run check`. A package smoke test uses the SDK's host resolver. Actual dashboard rendering, remote SSH deployments, and server-specific AI metric aggregation are not validated by these tests. Real service ingestion must be checked with an opted-in session, not synthetic activity written into the account.
