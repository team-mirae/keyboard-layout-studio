# mcp-server

Runs Keyboard Layout Studio (this repository) as one docker compose app with a server-side layout store
and an MCP endpoint, so claude.ai or any MCP client can read, edit and render saved layouts.

| What | Port | Who should reach it |
| --- | --- | --- |
| Studio web app, OAuth consent page, Connections page | 8850 | only your own devices |
| MCP endpoint (`/mcp`) and OAuth machine endpoints | 8851 | MCP clients; every new client must be approved on the consent page |

## Setup

1. Put a reverse proxy in front of both loopback ports. On the app port it must set `X-CS-Peer` to the
   caller's address; `OWNER_PEER_RE` decides which addresses may open the app. On the public port it may set
   `midway-client-ip` to the client's address (used for rate limiting failed attempts).
2. Set `APP_HOST`, `PUBLIC_HOSTS` and `OWNER_PEER_RE` (environment or `.env` next to `compose.yaml`).
3. From the repository root: `docker compose -f mcp-server/compose.yaml up -d --build`.

The public path list for the MCP side is `/mcp`, `/.well-known/oauth-*`, `/oauth/register`, `/oauth/token`
and `/oauth/revoke`, with GET and POST.

## Data

`mcp-server/data` (owned by uid 1000): `layouts/<name>.kls.json`, `history/` (30 versions per layout),
`trash/` (deletes) and `oauth.db` (clients and tokens, hashed). It is not committed.

The browser app keeps localStorage in step with the store through `web/ks-sync.js`, injected before the app.

## MCP tools

list_layouts, get_layout, export_layout, search_keycodes, list_presets, get_preset, list_versions,
get_version, render_as (PNG or SVG). With "Allow read and write" also save_layout, edit_layout,
rename_layout and delete_layout.
