# WakaCode

Native TypeScript WakaTime/Wakapi tracking for OpenCode V2. No `wakatime-cli` or binary downloads.

## Install

Add to `~/.config/opencode/opencode.json` (keep your existing plugins):

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["github:dtvnpoc/wakacode#main"]
}
```

Configure `~/.wakatime.cfg`:

```ini
[settings]
api_key = YOUR_API_KEY
# api_url = https://wakapi.example.com/api
```

Or set the key in the plugin entry instead:

```jsonc
{
  "plugins": [
    {
      "package": "github:dtvnpoc/wakacode#main",
      "options": {
        "api_key": "YOUR_API_KEY",
        "api_url": "https://wakapi.example.com/api" // optional
      }
    }
  ]
}
```

When `options` is set, WakaCode ignores `~/.wakatime.cfg` and `WAKATIME_API_KEY`. Options use the same names as the file's `[settings]` section. List settings such as `exclude` accept arrays, and `projectmap` accepts an object that maps patterns to project names. `import_cfg` isn't supported in options. Without `api_url`, WakaCode uses WakaTime.

Remove any other WakaTime plugin to avoid duplicate tracking. Use `/reload` if needed. Desktop may ask you to approve the `server-rpc` capability.

## Features

- Project activity in both sidebars. Open details with `/wakacode` or the Desktop title bar.
- All-time project coding time, model rankings with provider names since tracker start, and sync status. The Desktop activity dialog scrolls through every recorded model.
- AI token usage and provider-reported resolved models when available, prompt lengths, file activity, line changes, language, Git branch, and dependencies.
- Nested subagents grouped under their root project's name.
- Offline queue, retries, deduplication, and `.wakatime.cfg` privacy filters.

One server tracks both clients. For remote servers, install WakaCode and configure the key on the server; install it locally for Desktop display. No prompt text or source code is uploaded, and token counts stay hidden from the UI. Project totals require read access to the backend.

## Service-only tracking

No CLI or GUI needs to stay open. Install the plugin and configure credentials under the account running the OpenCode service. A session started through the API generates heartbeats while it works; an idle service does not generate coding time. Check `opencode service status` and the server log for `[wakacode]` warnings if no activity arrives. A service may not inherit `WAKATIME_API_KEY` from an interactive shell.

## Develop

```sh
npm ci
npm run check
```

Commit regenerated `dist/` files with source changes for Git-based installation. See [compatibility and operational limits](docs/compatibility.md).

MIT · Independent integration inspired by [opencode-wakatime](https://github.com/wakatime/opencode-wakatime).
