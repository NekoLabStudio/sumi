# Commands

The `sumi` CLI runs a self-hosted site, deploys to Cloudflare Workers, imports or exports site archives and recovers admin access if you ever get locked out.

In this guide you will learn:

- every subcommand the `sumi` CLI provides
- the flags and environment variables for `sumi serve`
- how to create API tokens and recover admin access from the terminal

## Command overview

Run `sumi help` at any time to print this command summary:

| Command | Description |
| --- | --- |
| `sumi serve` | Start the self-hosted HTTP server (SQLite + local disk or S3) |
| `sumi deploy` | Deploy to Cloudflare Workers with Wrangler |
| `sumi update [binary\|worker]` | Update the self-hosted `sumi` binary or a Cloudflare Worker and run pending migrations |
| `sumi migrate` | Run any pending SQLite database migrations on a local data directory |
| `sumi import <dir>` | Import an unzipped Sumi v3 export into your local SQLite data directory |
| `sumi export <file.zip>` | Export your site as a portable Markdown and media ZIP archive |
| `sumi token create` | Mint an admin bearer token from the terminal |
| `sumi auth recover` | Print a 15-minute single-use browser sign-in link to regain admin access |
| `sumi auth reset-password` | Reset or set the owner username and password interactively |
| `sumi theme init / dev / check / push` | Scaffold, preview with dummy data, validate and push custom themes |
| `sumi mcp [--print-config]` | Run the local stdio MCP server for offline Sumi docs and theme checks |
| `sumi login / logout / sites` | Connect the CLI to one or more hosted Sumi sites via IndieAuth |
| `sumi site / posts / pages / lists / media / replies / backup` | Manage a connected Sumi site from the terminal (`--json` supported) |
| `sumi version` | Print the installed Sumi version |

## AI assistants and MCP

Sumi provides two focused Model Context Protocol (MCP) servers:

- **Local CLI MCP (`sumi mcp`):** Runs over stdio with no login required. It gives local coding agents offline search and reading access to Sumi's documentation plus `theme_init`, `theme_check` and `theme_push`. Run `sumi mcp --print-config` to print the configuration snippet.
- **Built-in site MCP (`https://your-domain/mcp`):** Enabled automatically on every Sumi site (Cloudflare Workers and self-hosted). Paste the URL into Claude, ChatGPT, Cursor or another remote MCP client and approve access with your passkey or password via OAuth 2.1. Assistants can write and edit posts and upload media. An assistant only gets full access to settings, replies and sign-in when it asks for it, and the approval screen says so plainly. New posts created through MCP default to `draft` unless you ask to publish immediately, and connected assistants can be revoked at any time under **Settings** -> **Connected apps**.

## Running the server (`sumi serve`)

Start Sumi with flags or environment variables:

```bash
sumi serve --host 0.0.0.0 --port 3000 --data-dir ./data --site-url https://example.com
```

The supported flags and matching environment variables are:

| Flag | Environment variable | Default | Purpose |
| --- | --- | --- | --- |
| `--host` | `SUMI_HOST` | `127.0.0.1` | Bind address |
| `--port` | `SUMI_PORT` | `3000` | Listen port |
| `--data-dir` | `SUMI_DATA_DIR` | `./data` | Directory holding `sumi.db` and local media |
| `--site-url` | `SITE_URL` | Request origin | Public canonical site URL |
| `--bootstrap-token` | `BOOTSTRAP_TOKEN` | Auto-generated on first boot | One-time setup key (stops working once a passkey, password or token exists) |

Behind a reverse proxy, set `SUMI_TRUST_PROXY=1` so Sumi sees each visitor's real address (see [Self-hosting](../self-hosting.md)).

For S3-compatible media storage instead of local disk, set `SUMI_S3_ENDPOINT`, `SUMI_S3_BUCKET`, `SUMI_S3_ACCESS_KEY_ID`, `SUMI_S3_SECRET_ACCESS_KEY` and optionally `SUMI_S3_REGION` (defaults to `auto`).

## Emergency admin recovery

If you lose your passkey, password or authenticator device on a self-hosted server, generate a 15-minute single-use sign-in link from the server shell:

```bash
sumi auth recover --data-dir ./data --site-url https://example.com
```

Open the printed `/admin/recover?token=...` URL in your browser to sign straight into **Settings** -> **Sign-in & security**, where you can register a new passkey or update your password.

You can also reset your username and password directly in the terminal (add `--disable-2fa` if you also lost your authenticator app):

```bash
sumi auth reset-password --data-dir ./data --disable-2fa
```

## Exporting and importing content

Export your entire site (Markdown posts, pages, lists, themes, settings and media files) into a ZIP archive:

```bash
sumi export ./backup.zip --data-dir ./data
```

To import the content into a local site, unzip the Sumi v3 export and pass the folder containing `sumi.json` to the CLI. This also applies the exported site address and settings:

```bash
unzip ./backup.zip -d ./export
sumi import ./export --data-dir ./data
```
