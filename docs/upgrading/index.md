# Upgrading

These instructions update an existing Sumi v3 site. Choose the method you used to install it. Sumi applies database migrations automatically when the new version starts or handles a request.

## Before updating

Check the installed version in **Settings** under **Updates** and read the release notes below. Make a fresh [encrypted backup](../extras/backups.md) and check that you have its recovery key. Record the current version, domain and storage location.

> **Warning:** A v2 site needs a separate migration. Keep the original site files and generated output. The commands below do not convert a v2 site or its theme.

## Update a Cloudflare Worker

In Inkstead, open your website's Cloudflare hosting settings and choose **Update Sumi Engine**. Check that you have selected the correct website.

If you use the [CLI](../start/commands.md) and have configured self-updates on the site, check the available version and then update your connected Worker:

```bash
sumi update worker --site blog --check
sumi update worker --site blog
```

For a direct update without saved self-update credentials, provide `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_WORKER_NAME` and `CLOUDFLARE_API_TOKEN` in your local environment. Pass `--site-url https://example.com` to identify the site for follow-up checks.

For a deployment from source, check out the intended release and compare `wrangler.jsonc` with your current settings. Keep the Worker name, Durable Object and bucket bindings. Repeat the [deployment steps](../deployment/cloudflare-workers.md#deploy-from-a-checkout) without setting another bootstrap secret.

## Update a standalone installation

For an executable installed directly, check the available version and update from the server. Replace the example data directory with your own:

```bash
sumi update binary --check
sumi update binary --data-dir /var/lib/sumi
```

Restart the service after the update. If Homebrew manages the installation, use `brew upgrade nekolabstudio/tap/sumi` and restart the service instead.

## Update Docker

For a pinned image, set the new tag in your Compose file. From the same project directory, keeping your existing volume, run:

```bash
docker compose pull
docker compose up -d
docker compose logs sumi
```

If you started the container with `docker run`, pull the new image and recreate the container with the same volume and environment settings.

## Check the result

Check the running version in **Updates**. Open an existing post, load a photo, sign in and save a draft. Visit `/feed.xml` and check its links. If the site looks empty, check the data directory or Worker bindings before restoring anything. See [Troubleshooting](../extras/troubleshooting.md).

## Versions

<!-- newest-first -->
- [Sumi 3.0.1](/upgrading/3.0.1/)
- [Sumi 3.0.0](/upgrading/3.0.0/)
- [Sumi 2.6.0](/upgrading/2.6.0/)
- [Sumi 2.5.0](/upgrading/2.5.0/)
- [Sumi 2.4.1](/upgrading/2.4.1/)
- [Sumi 2.4.0](/upgrading/2.4.0/)
- [Inkstead Writer 2.3.2](/upgrading/2.3.2/)
- [Inkstead Writer 2.3.1](/upgrading/2.3.1/)
- [Inkstead Writer 2.3.0](/upgrading/2.3.0/)
- [Inkstead Writer 2.2.1](/upgrading/2.2.1/)
