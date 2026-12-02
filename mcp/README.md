# KaleidoSphere MCP Server (`ks-mcp`)

Zero-dependency stdio **Model Context Protocol (MCP)** server for KaleidoSphere, built solely on Node.js (`>=18`) built-in modules — no external npm packages required.

## Design Invariants

- **Single Source of Truth**: `mcp/server.js` imports and delegates directly to `cli/ks.js`. Every operation shares the exact same `withStateLock` concurrency protection, Unicode/CJK slug generator, tag/scope/limit validation, `.trash` safe archiving, and non-overwriting restore semantics as the `ks` CLI.
- **Zero npm Dependencies**: Runs directly with `node mcp/server.js` (or `ks-mcp` when installed via `bin`).
- **Dual Stdio Framing**: Speaks standard JSON-RPC 2.0 over stdio with both newline-delimited JSON (NDJSON) and LSP-style `Content-Length` framing.
- **Safe Lifecycle**: `ks_spark_rm` always archives to `<sparks>/.trash/` (never permanently deletes); `ks_spark_restore` never overwrites an existing active spark.

## Quick Configuration

Replace `/path/to/kaleidosphere` with your local repository path (or use `"command": "ks-mcp"` if linked globally). Set `KS_HOME` only if you want a non-default home directory (defaults to `~/.ks`).

### Claude Desktop (`claude_desktop_config.json`)

```json
{
  "mcpServers": {
    "kaleidosphere": {
      "command": "node",
      "args": ["/path/to/kaleidosphere/mcp/server.js"]
    }
  }
}
```

### Cursor (`.cursor/mcp.json` or `~/.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "kaleidosphere": {
      "command": "node",
      "args": ["/path/to/kaleidosphere/mcp/server.js"],
      "env": {
        "KS_HOME": "~/.ks"
      }
    }
  }
}
```

### ZCode (`~/.zcode/settings.json` / `.mcp.json`)

```json
{
  "mcpServers": {
    "kaleidosphere": {
      "command": "node",
      "args": ["/path/to/kaleidosphere/mcp/server.js"]
    }
  }
}
```

You can also pass a default home directory on the command line: `node mcp/server.js --home /path/to/ks-home`. Every tool also accepts an optional per-call `home` parameter.

## Exposed Tools (7)

| Tool | Read/Write | Parameters | Description |
| --- | --- | --- | --- |
| `ks_spark_list` | Read | `scope?`, `tag?`, `tags?`, `limit?`, `home?` | List sparks with optional exact `scope`, `tag`/`tags` (AND semantics), and `limit`; returns `totalSparks` and `truncated` accounting. |
| `ks_spark_find` | Read | `query`, `scope?`, `tag?`, `tags?`, `limit?`, `home?` | Multi-term AND search across title, path, and body; pre-filters by `scope`/`tags`, returns `snippet` plus `scannedSparks`/`matchedSparks` accounting. |
| `ks_spark_create` | Write | `title`, `body?` / `content?`, `scope?`, `tags?`, `home?` | Create a new spark Markdown file under `withStateLock` with CLI-identical Unicode/CJK slug and tag validation. |
| `ks_spark_inspect` | Read | `id`, `home?` | Read one spark in full by ID: frontmatter metadata (title/scope/tags), file path, and the complete Markdown body content. |
| `ks_spark_rm` | Write | `id`, `home?` | Safely archive a spark by ID into `<sparks>/.trash/` (never permanently deletes). |
| `ks_spark_restore` | Read/Write | `list?`, `id?`, `home?` | List `.trash` entries (`list: true`) or restore a trash entry by `id` without overwriting active sparks. |
| `ks_project_list` | Read | `tag?`, `tags?`, `lifecycle?`, `home?` | Read-only overview of registered projects, optionally filtered by tag(s) and lifecycle (`active` / `paused` / `archived`). |

## Protocol Coverage

- `initialize` (returns `protocolVersion`, `capabilities: { tools: {} }`, `serverInfo`)
- `notifications/initialized` (silent, no response)
- `ping`
- `tools/list`
- `tools/call` (structured JSON text payload; invalid arguments or runtime errors return `isError: true` without crashing)
- Unknown methods return JSON-RPC `-32601`; malformed JSON returns `-32700`; EOF exits cleanly with code `0`.
