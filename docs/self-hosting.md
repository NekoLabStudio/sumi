# Self-hosting Sumi

Run Sumi on a computer you control. The standalone program and Docker image both serve the website, run scheduled tasks and store your data in SQLite. You only need one of them.

## Install the standalone program

On Apple silicon Macs and Linux machines with x86_64 or arm64 processors, install a v3 release with Homebrew:

```bash
brew install nekolabstudio/tap/sumi
```

Alternatively, use the shell installer. This example puts the executable in a directory you own. Include that directory in your `PATH`:

```bash
curl -fsSL https://oss.nekolab.studio/sumi/install.sh | sh -s -- --dir "$HOME/.local/bin"
```

On 64-bit Windows with an x86 processor, download `sumi-windows-x64.exe` and `SHA256SUMS.txt` from the same [v3 release](https://github.com/NekoLabStudio/sumi/releases). Compare the result of this PowerShell command with the entry for the executable:

```powershell
Get-FileHash .\sumi-windows-x64.exe -Algorithm SHA256
```

If the values match, rename the file to `sumi.exe` and put it in a directory on your `PATH`.

Check that you have version 3 before continuing. If a package still supplies v2, use the [v3 source instructions](https://github.com/NekoLabStudio/sumi#try-v3-locally) instead:

```bash
sumi version
```

## Start the server

For a local trial, follow [Getting started](start/getting-started.md). For a public site, choose a domain and [set up HTTPS](deployment/domains.md). These examples assume a reverse proxy on the same server.

Create a persistent directory that the account running Sumi can write to. Replace `example.com` with your domain. On Linux, start the server with:

```bash
SUMI_TRUST_PROXY=1 sumi serve --host 127.0.0.1 --port 3000 --data-dir /var/lib/sumi --site-url https://example.com
```

Keep the process running. For a permanent installation, use your operating system's service manager with the same account, environment and absolute paths. Configure it to restart Sumi after a reboot.

## Run with Docker instead

The Linux image supports amd64 and arm64. Use an image tag for the v3 release you want to run. The examples use `latest`. Check its version first:

```bash
docker run --rm ghcr.io/nekolabstudio/sumi:latest version
```

With a reverse proxy on the host, start one container and read its first log messages:

```bash
docker run -d --name sumi --restart unless-stopped \
  -p 127.0.0.1:3000:3000 -v sumi-data:/data \
  -e SITE_URL=https://example.com -e SUMI_TRUST_PROXY=1 \
  ghcr.io/nekolabstudio/sumi:latest
docker logs sumi
```

Alternatively, save this as `compose.yaml`. Compose creates a named volume for this project:

```yaml
services:
  sumi:
    image: ghcr.io/nekolabstudio/sumi:latest
    restart: unless-stopped
    ports:
      - "127.0.0.1:3000:3000"
    environment:
      SITE_URL: https://example.com
      SUMI_TRUST_PROXY: "1"
    volumes:
      - sumi-data:/data
volumes:
  sumi-data:
```

From the directory containing that file, start Sumi and read its logs:

```bash
docker compose up -d
docker compose logs sumi
```

## Sign in for the first time

Visit `https://example.com/admin` once your proxy is ready. On a fresh installation without a configured bootstrap secret, Sumi prints an initial admin token. Treat the terminal output and container logs as private.

Paste the token, finish [setup](start/getting-started.md) and test a second sign-in. Revoke **Initial admin token** under **Settings**, **Connected apps**. If you missed the token, follow [Sign-in and recovery](extras/security.md).

## Choose media storage

The database is `sumi.sqlite` inside the data directory. Local media lives under `media/` in that directory. For Docker the directory is `/data`. Keep the volume when replacing a container.

To put uploads in an S3-compatible bucket instead, set these variables in the service environment before starting Sumi. For Docker, pass them into the container. Replace the examples with values from your provider:

```bash
export SUMI_S3_ENDPOINT=https://your-account-id.r2.cloudflarestorage.com
export SUMI_S3_BUCKET=my-sumi-media
export SUMI_S3_ACCESS_KEY_ID=your-access-key
export SUMI_S3_SECRET_ACCESS_KEY=your-secret-key
export SUMI_S3_REGION=auto
```

Keep credentials out of source control. Changing storage settings does not copy existing files. If you have already uploaded media, [back up your site](extras/backups.md) and transfer the files with their original keys before switching.

## Check your installation

Visit `/api/v1/health` and check for `"ok":true`. Upload a photo to a draft, reload the draft and confirm the photo opens. Restart Sumi and check that the draft is still there.

You can now [connect Inkstead](extras/app-connection.md), [schedule backups](extras/backups.md) or [manage your site from the terminal](start/commands.md). See [Upgrading](upgrading/index.md) when a new version is available.
