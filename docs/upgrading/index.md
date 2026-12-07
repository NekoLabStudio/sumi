# Upgrading

Sumi applies SQLite schema migrations automatically on startup, so upgrading a v3 site takes one step with no manual config changes.

## Updating on Cloudflare Workers

If you created your site through Inkstead, open **Website Settings** -> **Cloudflare Hosting** and tap **Update Sumi Engine**. Inkstead uploads the latest signed `sumi-worker.js` bundle to your existing Worker while leaving your SQLite Durable Object and R2 media untouched.

If you deploy from a local checkout, pull the latest release and run:

```bash
sumi deploy
```

## Updating a self-hosted site

For the standalone binary, re-run the installer and restart your service:

```bash
curl -fsSL https://oss.nekolab.studio/sumi/install.sh | sh
```

For Docker Compose, pull the latest image and recreate the container:

```bash
docker compose pull
docker compose up -d
```

## Moving from Sumi v2

Sumi v2 sites use a static Git workflow instead of a live SQLite backend. Start a fresh v3 site and import your v2 folder following the [Migrating from Sumi v2](../extras/migrating-from-v2.md) guide.

## Versions

<!-- newest-first -->
- [Sumi 2.6.0](/upgrading/2.6.0/)
- [Sumi 2.5.0](/upgrading/2.5.0/)
- [Sumi 2.4.1](/upgrading/2.4.1/)
- [Sumi 2.4.0](/upgrading/2.4.0/)
- [Inkstead Writer 2.3.2](/upgrading/2.3.2/)
- [Inkstead Writer 2.3.1](/upgrading/2.3.1/)
- [Inkstead Writer 2.3.0](/upgrading/2.3.0/)
- [Inkstead Writer 2.2.1](/upgrading/2.2.1/)
