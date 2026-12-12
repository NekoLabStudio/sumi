# Self-hosting Sumi

You can run Sumi on any macOS, Linux or Windows machine, VPS or home server using either the standalone binary or the official Docker image. Both include SQLite, WASM image optimisation, video streaming, ActivityPub and the embedded ATProto PDS in a single process.

## Option 1: Standalone binary

Install the prebuilt binary on macOS (Apple Silicon) or Linux (x86_64 or arm64) with Homebrew:

```bash
brew install nekolabstudio/tap/sumi
```

Or use the shell installer with SHA-256 checksum verification:

```bash
curl -fsSL https://oss.nekolab.studio/sumi/install.sh | sh
```

On Windows (x86_64), download `sumi-windows-x64.exe` from [GitHub Releases](https://github.com/NekoLabStudio/sumi/releases) and verify it against `SHA256SUMS.txt`.

To install into a custom folder without `sudo`, pass `--dir`:

```bash
curl -fsSL https://oss.nekolab.studio/sumi/install.sh | sh -s -- --dir "$HOME/.local/bin"
```

Start your site pointing at a persistent data directory and your public domain:

```bash
sumi serve --host 0.0.0.0 --port 3000 --data-dir /var/lib/sumi --site-url https://example.com
```

On first boot, Sumi creates `/var/lib/sumi/sumi.db` and prints a one-time setup key. Open `https://example.com/admin` in your browser to finish the setup guide.

## Option 2: Docker and Docker Compose

Sumi publishes multi-architecture container images (`linux/amd64` and `linux/arm64`) to GitHub Container Registry at `ghcr.io/nekolabstudio/sumi`.

Run Sumi directly with Docker:

```bash
docker run -d \
  --name sumi \
  --restart unless-stopped \
  -p 3000:3000 \
  -v sumi-data:/data \
  -e SITE_URL=https://example.com \
  ghcr.io/nekolabstudio/sumi:latest
```

Or save a `docker-compose.yml` file for easy upgrades:

```yaml
services:
  sumi:
    image: ghcr.io/nekolabstudio/sumi:latest
    restart: unless-stopped
    ports:
      - "127.0.0.1:3000:3000"
    environment:
      SITE_URL: https://example.com
    volumes:
      - ./data:/data
```

Start the container and check its logs for your first-boot setup key:

```bash
docker compose up -d
docker compose logs sumi
```

## Reverse proxy and HTTPS

Passkeys, ActivityPub and Bluesky PDS require HTTPS on your public domain. Put Caddy, Nginx or Cloudflare Tunnel in front of port `3000`.

With Caddy, automatic TLS takes three lines in your `Caddyfile`:

```text
example.com {
    reverse_proxy 127.0.0.1:3000
}
```

When Sumi sits behind a proxy, tell it to trust the proxy's forwarded headers so it sees each visitor's real address and the original `https` scheme:

```bash
export SUMI_TRUST_PROXY=1
```

Without this, every visitor appears to come from the proxy, so a run of failed sign-ins from anyone would briefly lock sign-in for everyone. Sumi uses the last address in `X-Forwarded-For`, which is the one your proxy adds itself.

> **Warning:** Only set `SUMI_TRUST_PROXY` when port `3000` is reachable solely through your proxy. If visitors can reach Sumi directly, they could send their own forwarded headers.

> **Note:** Make sure your reverse proxy forwards WebSocket upgrades (`Upgrade` and `Connection` headers) if you enable the embedded Bluesky ATProto PDS so the Bluesky relay can subscribe to `/xrpc/com.atproto.sync.subscribeRepos`. Caddy does this automatically.

## Storing media in S3 or R2

By default, uploaded photos and videos live inside `<data-dir>/media/`. To store media in Cloudflare R2, Backblaze B2, MinIO or Amazon S3 instead, set these environment variables:

```bash
export SUMI_S3_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com
export SUMI_S3_BUCKET=my-sumi-media
export SUMI_S3_ACCESS_KEY_ID=...
export SUMI_S3_SECRET_ACCESS_KEY=...
export SUMI_S3_REGION=auto
```

## Backups and upgrades

All state lives in `<data-dir>/sumi.db` plus `<data-dir>/media/` (or your S3 bucket). You have two backup options under **Settings** -> **Backups & migration**:

- **Manual portable export:** Download a Markdown and media ZIP backup from the admin UI at any time, or run `sumi export backup.zip --data-dir /var/lib/sumi`.
- **Automated encrypted backups** store your database, uploaded media and ATProto blobs in S3-compatible storage, Google Drive or both. Generate a recovery key, save it in your password manager and choose a schedule and retention period. Sumi stores only the public key.

### Choosing what to back up

Encrypted snapshots always include your ActivityPub and ATProto private identity keys. For each destination you can also include service credentials for syndication, GitHub and self-updates. A separate option includes your owner password hash, two-factor secret, passkey records and recovery code hashes. Restoring these records replaces your current sign-in details with those from the snapshot.

If you previously enabled the combined credentials option, both options remain selected after upgrading. Review them under **Settings** > **Backups & migration**.

### Backing up to iCloud Drive with Inkstead

Open your website’s backup settings in Inkstead and generate a recovery key. You can save new keys to iCloud Keychain or import a key you already have. Keep another copy somewhere you can access if you lose access to your Apple Account.

Choose **iCloud Drive** and run a backup. Inkstead downloads encrypted files from your website over HTTPS. Your device needs access to iCloud Drive and enough space for the files. If you want to include credentials, first sign in to your website in a browser and allow connected admin apps to export credentials under **Backups & migration**. Rotating your recovery key resets this permission.

Automatic backups run on the device where you enable them. On iPhone and iPad the system chooses when to run background tasks. Open Inkstead to catch up on overdue backups. On Mac, leave Inkstead running. Retention removes old snapshots once files have synced and keeps shared media.

To restore, connect the destination website in Inkstead, choose the original website under **iCloud Drive** and select a snapshot. Authenticate on your device or enter the recovery key when prompted. Inkstead decrypts iCloud backups locally. Restoring from S3 or Google Drive sends the recovery key to your website for that restore.

### Restoring a backup

For a full restore, configure media storage and choose a snapshot from your backup destination. Enter the recovery key you used when you made that backup. Sumi restores missing files before replacing the database. The encrypted snapshot you can download separately contains only the database. Keep a separate copy of your media if you use that download.

> **Tip:** Run a fresh backup after upgrading. Older backups may lack ATProto blobs. The first backup after upgrading or rotating your key uploads a new encrypted copy of your files. Keep older recovery keys for as long as you keep the corresponding snapshots.

### Upgrading Sumi

To upgrade a standalone binary, run `sumi update` (add `--data-dir /var/lib/sumi` to apply pending database migrations right away, then restart your `sumi serve` service). For Docker, run `docker compose pull && docker compose up -d`. Database migrations also run automatically on startup.

## Connecting Inkstead

Once your self-hosted site is reachable over HTTPS, open Inkstead, tap **Connect Existing Website** and enter your domain. Inkstead discovers Sumi via IndieAuth automatically and connects in one step.

## Managing a hosted site with the CLI

The `sumi` binary is not only a server. You can also connect it to any hosted Sumi site (whether on Cloudflare Workers, a VPS or Docker) to publish posts, manage settings, upload media, push themes and trigger backups from your terminal:

```bash
sumi login https://example.com
sumi posts new --title "Hello from the CLI" --body "Written straight from the terminal."
sumi site info
sumi backup run
```

`sumi login` opens your browser for IndieAuth sign-in and stores the access token in `~/.config/sumi/sites.json`. For CI or scripts, pass `--site` and `--token` or set `SUMI_SITE` and `SUMI_TOKEN`. Run `sumi help` for the full command list, and add `--json` to any read command for machine-readable output.

Every Sumi site also exposes a built-in remote MCP endpoint at `https://example.com/mcp` with OAuth 2.1 discovery, so you can connect cloud AI assistants like Claude or ChatGPT using your existing passkey or password. For local coding agents building themes, run `sumi mcp` over stdio to access bundled Sumi docs and `theme_check`.
