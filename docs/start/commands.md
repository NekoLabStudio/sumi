# Command reference

Run `sumi help` for a command summary and `sumi version` to check your installation. Local commands work on files on this computer. Remote commands use the website you selected at sign-in.

In this guide you will learn:

- how to run and administer a local installation
- how to manage a remote site without publishing by accident
- how to export content, check backups and deploy updates

## Run a local site

Start a site in a new or existing directory:

```bash
sumi serve --data-dir ./data
```

Open `http://127.0.0.1:3000/admin`. See [Getting started](getting-started.md) for the first sign-in. Flags take precedence over the corresponding environment variables.

| Flag | Environment variable | Default |
| --- | --- | --- |
| `--host` | `SUMI_HOST` | `127.0.0.1` |
| `--port` | `SUMI_PORT` | `3000` |
| `--data-dir` | `SUMI_DATA_DIR` | `./data`, containing `sumi.sqlite` and local media |
| `--site-url` | `SITE_URL` | Request address when no saved address applies |
| `--bootstrap-token` | `BOOTSTRAP_TOKEN` | On a fresh site without this setting Sumi generates an admin token |

For `SUMI_TRUST_PROXY` see [Domains and HTTPS](../deployment/domains.md). For `SUMI_S3_ENDPOINT`, `SUMI_S3_BUCKET`, `SUMI_S3_ACCESS_KEY_ID`, `SUMI_S3_SECRET_ACCESS_KEY` and `SUMI_S3_REGION` see [Self-hosting](../self-hosting.md#choose-media-storage).

## Administer a local installation

Use the same `--data-dir` as the running server for each of these commands. They work directly on that database even if you are logged in to a different website.

| Command | Purpose |
| --- | --- |
| `sumi migrate` | Apply pending database migrations. Startup also runs them. |
| `sumi token create --name "My script"` | Create an admin token. Store the printed value privately. |
| `sumi auth recover --site-url https://example.com` | Create a single-use browser link valid for 15 minutes. |
| `sumi auth reset-password --username sam` | Set a username and enter a new password at the prompt. |

If you also lost your authenticator, see [Sign-in and recovery](../extras/security.md) before using this command:

```bash
sumi auth reset-password --data-dir ./data --clear-2fa
```

## Export and import

Save a portable ZIP of site settings, posts, pages, replies, lists, media and custom themes. For social identity keys and database recovery use [encrypted backups](../extras/backups.md).

To export a local installation, run:

```bash
sumi export ./backup.zip --data-dir ./data
```

To inspect a copy without replacing local settings, use a fresh data directory. Unset any live S3 configuration for a local trial. This example assumes a v3 export with `sumi.json` at its root:

```bash
unzip ./backup.zip -d ./export
sumi import ./export --data-dir ./imported-data
```

Check the counts printed by the importer, including skipped posts. The import can apply the original website address and settings. Review them before making the new site public.

## Connect to a remote site

Sign in through your browser and give the site a short name:

```bash
sumi login https://example.com --alias blog
sumi sites
sumi site use blog
sumi site info --site blog
```

The CLI stores tokens in `sites.json` under `SUMI_CONFIG_DIR`, or under `sumi` in your configuration directory (usually `~/.config/sumi`). Keep this file private. Use `sumi logout blog` to remove a saved connection. Revoke access on the website under **Connected apps**.

For scripts, provide `SUMI_SITE` and `SUMI_TOKEN` through your environment. You can also specify `--site` and `--token`. Prefer a secret store over entering tokens in shell history. Many read commands accept `--json`.

## Manage writing and settings

`sumi posts new` publishes by default. To practise, create a draft and list drafts on the selected site:

```bash
sumi posts new --site blog --status draft --title "Field notes" --body "A morning in Nara."
sumi posts list --site blog --status draft --json
```

Replace placeholders such as `<id>` with the value from a list command. Check the selected website before editing or deleting anything.

| Command | Purpose |
| --- | --- |
| `sumi site set --title "Field notes"` | Change site details. Other options include `--author`, `--description`, `--theme` and `--accent`. |
| `sumi posts get <id-or-slug>` | Read one post. |
| `sumi posts new --file post.md` | Create from a file. Use `--edit` to open an editor. |
| `sumi posts edit <id>` | Edit an existing post. |
| `sumi posts delete <id>` | Delete a post. |
| `sumi pages list` | List pages. The same `get`, `new`, `edit` and `delete` operations work with `pages`. |
| `sumi lists list` | Show list names, visibility and addresses. |
| `sumi lists items <name>` | Read one list's items. |
| `sumi lists add-item <name> --title "Tea"` | Add an item. Use `--url` and `--body` for a link and notes. |
| `sumi lists delete <name>` | Delete an entire list. |
| `sumi media upload photo.jpg` | Upload a file and print its address. |
| `sumi replies list` | Find reply IDs. Use `sumi replies approve <id>`, `reject` or `delete` to moderate them. |
| `sumi jobs run` | Run due background work. This can publish scheduled posts or send deliveries. |

## Themes and assistants

Use these commands for [theme development](../developers/building-a-theme.md). The first three run locally. The others use a connected site.

| Command | Purpose |
| --- | --- |
| `sumi theme init ./notes --from editorial` | Create a theme folder. |
| `sumi theme dev ./notes --open` | Preview with sample content. |
| `sumi theme check ./notes --json` | Parse templates and check sample routes. |
| `sumi theme list` | List installed themes. |
| `sumi theme push ./notes` | Upload a folder. Add `--activate` to switch to it. |
| `sumi theme install owner/repo` | Install from GitHub. Options include `--branch`, `--path`, `--auto-update` and `--activate`. |
| `sumi theme sync <id>` | Refresh a GitHub theme. |
| `sumi theme remove <id>` | Remove a custom theme. |

`sumi mcp` runs the local assistant server. Use `sumi mcp --print-config` to see the client configuration. See [API and MCP](../developers/api.md).

## Back up a remote site

First check that the selected destination is configured. For Google Drive, run:

```bash
sumi backup status
sumi backup run gdrive
sumi backup snapshots gdrive
```

Use `s3` instead of `gdrive` for S3. The default destination for `run` and `snapshots` is S3. Use `sumi backup download backup.zip` for a portable export of the connected site.

`sumi backup restore <provider> <snapshot-id>` replaces site data. Supply `SUMI_BACKUP_KEY` privately or use `--key`. Review the [restore procedure](../extras/backups.md#restore-a-site) first.

## Deploy and update

Run `sumi deploy` in a [Cloudflare checkout](../deployment/cloudflare-workers.md). Use `--bucket` to match a customised bucket name or `--no-r2` to omit media storage.

`sumi update binary --check` checks the standalone program. `sumi update worker --check --site blog` checks a connected Worker. See [Upgrading](../upgrading/index.md) for installation and restart instructions.
