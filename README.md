# WakaCode

Native TypeScript WakaTime activity tracking for OpenCode V2. No `wakatime-cli`, binary downloads, or external tracking process. WakaCode posts heartbeats directly to WakaTime or a compatible self-hosted API such as Wakapi.

## Install

Requires OpenCode V2 (developed against 2.6.6) and a configured WakaTime account.

For a local checkout:

```sh
npm ci
npm run check
```

Add the checkout directory to your **global** `~/.config/opencode/opencode.json` (or `opencode.jsonc`), preserving any existing plugins:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/absolute/path/to/wakacode"]
}
```

On Windows use a path such as `C:/Users/you/code/wakacode`. After the package is published, the directory entry can be replaced by its package name `wakacode` (not published by this repo).

OpenCode reloads watched configuration when it changes. Use `/reload` if needed. The server integration works for **both Desktop (GUI) and terminal (TUI)**, as well as headless sessions. There is no separate TUI/GUI extension to install. The API key stays on the server; install the package locally for Desktop display and for SSH/remote servers install the plugin and configure WakaTime on that server. A shared server captures a session only once regardless of the number of connected clients.

## Tracking display

Use **/wakacode** in the TUI or click **WakaCode** in the Desktop title bar. Both clients offer **WakaCode: Activity** in the command palette. Desktop asks for the server-rpc capability. The TUI shows project activity in the session sidebar and a compact indicator in the home and prompt footers.

- **All-time project coding time** includes the project's entire recorded history on your WakaTime/Wakapi account, including time logged by other editors under the same project name. It does not reset at midnight or when OpenCode reloads. If the backend cannot provide project totals, tracking can still work and the display marks the time unavailable or stale.
- **Top models** ranks up to five models by recorded steps in this project since the tracker started. Nested subagents sync to their root session's project, retaining individual model and session identities. Privacy filters still apply. If ancestry cannot be resolved safely, that heartbeat is skipped.
- **Tracking and delivery** show server-wide queue health and last successful sync. Token counts still sync to the backend but are not included in the display RPC or either interface.

## Configuration

WakaCode reads `~/.wakatime.cfg` without modifying it:

```ini
[settings]
api_key = YOUR_API_KEY
# Optional: default is https://api.wakatime.com/api/v1
# api_url = https://wakapi.example.com/api
```

`WAKATIME_HOME` can select a different directory containing `.wakatime.cfg`; `WAKATIME_API_KEY` overrides the key in the file. A missing key disables tracking. Do not put keys in `opencode.json` or in this repository.

## What is tracked

- Agent execution heartbeats, with pauses for permission requests and forms.
- Successful file reads and structured write/edit/patch results, including added/deleted lines and signed AI line changes.
- Per-step input, output, cached input and reasoning token usage under the actual model ID. Cache writes count toward input; reasoning counts toward output.
- Delivered user prompt lengths (Unicode characters), session IDs, project/branch, language and common JavaScript/TypeScript dependencies.

## Activity and privacy

WakaCode observes live server events for all sessions on the server; configure it globally and use the WakaTime privacy filters to restrict activity. It does not download or read historical transcripts, estimate tokens from text, or upload prompt/source/tool-output content. It reports agent execution activity, not keystroke-based human editor time. WakaTime calculates durations from timestamps; idle gaps are subject to your server's duration timeout. Model-level statistics, token accounting and AI metrics depend on the destination server's implementation, and are not billed by this plugin independently.

The service receives file names (unless hidden), project and branch names, languages, machine/editor/OS information, session/model identifiers and numeric activity metrics. On Wakapi versions which exclude AI app heartbeats from duration totals, model-only activity may not contribute to coding time. File activity is reported separately. No artificial file path is generated to inflate time.

## Reliability

Heartbeats are queued locally before sending by default. Batches use the WakaTime-compatible bulk API, with retry and per-item acknowledgement. The queue is separate from the official CLI cache, and partitioned by destination, account and privacy policy. A crash after the server accepted data but before local acknowledgement may cause a retry; exactly-once delivery is not guaranteed. No synthetic heartbeat is sent to your real account by the tests.

## Development

```sh
npm ci
npm run check
npm pack --dry-run
```

The tests use isolated temporary directories, fake credentials and mock API responses. Commit the regenerated `dist/` files with source changes so Git-based installations work without a build hook. See [compatibility notes](docs/compatibility.md) for precise support and limitations.

Inspired by the official [opencode-wakatime](https://github.com/wakatime/opencode-wakatime) and the V2 TypeScript packaging pattern in [ask87_opencode](https://github.com/thedtvn/ask87_opencode). Independent implementation, not an official WakaTime product.
