# Compatibility and operational limits

WakaCode targets the OpenCode 2.6.6 server plugin SDK. Both the TUI and Desktop submit their work to this server; tracking is deliberately server-side rather than implemented twice. The TSX TUI and Desktop (GUI contract 1.22) displays consume the read-only wakacode.status RPC. Project time covers all recorded history. WakaTime uses the project filter on `all_time_since_today`; Wakapi uses the matching project in `stats/all_time`. A backend that denies read access cannot supply this total. Model rankings are local to this tracker run, not historical rankings.

## Native API delivery

- Default destination: `https://api.wakatime.com/api/v1`; a configured Wakapi `/api` base is also accepted.
- Basic authentication with the API key, HTTPS (loopback HTTP for development), no automatic redirects, bulk writes of at most 25 records.
- Per-item responses acknowledge successful entries; temporary failures and ambiguous responses are retained and retried. Explicit invalid-item responses may be discarded with a warning. Network retries cannot guarantee exactly-once delivery across the remote acceptance/local acknowledgement boundary.
- The local outbox is under `~/.wakatime/wakacode/` (or the configured WakaTime home), with metadata-only payloads, a per-policy namespace, and a process ownership lock. After an abrupt termination, if a stale `owner.lock` blocks loading, inspect the PID stored in the lock and remove only that lock after verifying the owner is no longer running. Leave queued records intact. Separate servers using the same spool cannot send concurrently. Changing credentials, machine name or privacy policy isolates older records; they are not automatically migrated.
- `offline = false` uses only an in-memory queue; records may be lost on shutdown. Durable mode limits pending records and deduplication receipts; old receipts expire. Recovery is not a guarantee against disk or OS failure.

## Configuration scope

Supported settings include `api_key`, `api_url`, `import_cfg`, `hostname`, `heartbeat_frequency` (minutes), `offline`, `debug`, `subscription_plan`, `include`, `exclude`, `hide_file_names`, `hide_project_names`, `hide_branch_names`, `exclude_unknown_project`, `project_from_git_remote`, and project mapping. Regex matching follows JavaScript syntax. Built-in sensitive-path exclusions apply independently of user patterns. Unsafe or unsupported privacy switches may disable the integration. The plugin reads configuration when the shared coordinator starts, not for each event; fully unload and reload the plugin after editing the file. The current server process is the tracking scope.

This is a native implementation of the main WakaTime plugin heartbeat workflow, not a drop-in port of every CLI flag or WakaTime dashboard endpoint. No CLI-specific offline database migration, historical transcript replay, external durations, OAuth dashboard reads, proxy customization, or insecure TLS override is provided. Language/dependency recognition is limited, and no token estimator or independent price table is used. WakaTime estimates AI costs from model and token metadata; its heartbeat API does not accept an explicit USD cost.

For OmniRoute, native HTTP hooks observe the `X-OmniRoute-Model` header for primary model calls. Completed steps use the resolved model only when the response can be correlated to that step without ambiguity; otherwise they retain the requested model. No request or response bodies, gateway credentials, or historical gateway logs are read. The activity displays show `model (provider)` when the provider is known; OmniRoute's upstream provider comes from `X-OmniRoute-Provider`. Provider labels remain local metadata, and heartbeat model identifiers stay unchanged for pricing compatibility. This improves model attribution for new activity, not historical records or exact billing.

## Verification

The focused tests cover configuration, event processing, transport responses, offline recovery, and shared plugin lifecycle. The full check is `npm run check`. A package smoke test uses the SDK's host resolver. Actual dashboard rendering, remote SSH deployments, and server-specific AI metric aggregation are not validated by these tests. Real service ingestion must be checked with an opted-in session, not synthetic activity written into the account.
