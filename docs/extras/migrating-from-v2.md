# Migrating from Sumi v2

You can keep your v2 site online while you check a separate v3 copy. Keep the original repository, media and deployed site until you have tested the new site and its backups.

## Prepare the site

Build the latest v2 site so that its `dist/` directory contains the public pages and both feeds. Keep `sumi.json` and the original `content/` directory beside it. Sumi v3 uses Liquid templates. Port any custom `.sumi` templates and copy the required fonts, scripts and images into the Liquid theme's `public/` directory.

The default post address is `/year/month/day/slug/`. Sumi uses the publication date in the site's time zone. Posts with the same slug on different days keep separate addresses.

## Import a folder in the web admin

For a direct import, open **Settings** and select **Backups & import**. Choose the original folder containing `sumi.json` and `content/`, then select **Import folder**. If the site includes media, set up storage first. The web importer keeps the destination site address. Install the Liquid theme and its public assets separately.

Sumi uploads each media file separately before importing the Markdown in batches. If an upload stops, the message identifies the file. Fix the problem and select **Import folder** again. Sumi keeps identical media, stops on conflicting files and skips posts and pages at existing addresses. Matching list items are updated.

## Rehearse a migration

For a dated v2 site with a custom Liquid theme, run the following from a Sumi v3 source checkout with Node 24 or later and dependencies installed:

```bash
npm run build:node
node scripts/migrate-v2.mjs ../my-site --theme ../my-liquid-theme
```

The script creates a temporary local site and removes it afterwards. It compares published post paths with the v2 build, loads every generated index page, checks the feed identifiers and compares the bytes of each file under `content/media/`. It also simulates automatic media cleanup and restores an encrypted copy into a second temporary site.

The script expects a small site with up to 500 published posts and both feed formats. Check any failures before continuing. A successful rehearsal does not change your domain.

## Load a staging Worker

Deploy the same v3 code to a separate Worker with its own empty database and R2 bucket. Set its site URL to its temporary Worker address. Leave social integrations disabled. The staging site will serve published content publicly.

Set `SUMI_STAGING_TOKEN` in the environment to an admin token for the staging site. Run the rehearsal again with the staging address:

```bash
node scripts/migrate-v2.mjs ../my-site --theme ../my-liquid-theme --target https://preview.example.workers.dev
```

The script uploads one media file at a time. If that step stops, run the command again. It skips identical files and stops on a conflict. Once posts, pages or lists exist, use a fresh staging site for another full import.

## Import into a self-hosted site

For a direct import into a new standalone data directory, run:

```bash
sumi import ../my-site --data-dir ./data
```

This command uses the URL in the source configuration. It imports content and settings without checking a built site. Install and select your Liquid theme separately.

## Check the result and move the domain

Check the home page, older posts, lists, photos and navigation. Confirm that the dates and cross-post links match. The import copies list definitions and items. Move any live reservation records separately. Imported media stays available even when no post links to it.

Pause publishing on v2 before the final import. If anything has changed, rebuild v2 and repeat the migration into a fresh destination. Configure encrypted backups and test a restore before switching the domain. Keep your recovery key somewhere safe.

When ready, move the domain to the new site and set the v3 site URL to your original address. Check an old post link and both feeds on the live domain before enabling social integrations. Keep the v2 deployment available so you can move the domain back if needed.
