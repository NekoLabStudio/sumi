# Hosting on Cloudflare Workers

You can run Sumi in your own Cloudflare account without maintaining a server. Each site uses a Worker and a SQLite Durable Object. Enable R2 if you want to upload files or install custom themes. Check your account's usage and billing settings when choosing a plan.

## Set up with Inkstead

1. Choose **Create Website** in Inkstead and follow the link to create a scoped Cloudflare API token.
2. Paste the token into Inkstead. If it has access to several accounts, select the one that owns your domain.
3. Choose an address. A `workers.dev` address lets you try the site. Choose a [custom domain](domains.md) before hosting your Fediverse or Bluesky account.
4. Complete the prompts to create the site. Open the website to check its address and set up a passkey if you want to use the web admin.

If you have already created the site, [connect to it](../extras/app-connection.md) instead of deploying a second Worker.

## Deploy from a checkout

Use a v3 checkout with Node.js 24 or later and npm. The deploy command needs the source files, `wrangler.jsonc` and Wrangler. Run it from the repository root.

Review the Worker name and bucket in `wrangler.jsonc` before deploying. The defaults are `sumi` and `sumi-media`. Choose distinct names for separate sites. Sign in to the account where you want to create the Worker:

```bash
npm ci
npx wrangler login
npx wrangler whoami
```

Deploy the Worker. This builds the local CLI and runs its deploy command:

```bash
npm run deploy
```

The helper tries to create the default bucket. If you changed its name, pass the same name with `npm run deploy -- --bucket my-bucket`. For a site without uploads, use `npm run deploy -- --no-r2`.

## Set the first sign-in secret

On a new manual deployment, the helper prints the next command. Generate a long random value in a password manager. Run this command and paste the value when Wrangler prompts you:

```bash
npx wrangler secret put BOOTSTRAP_TOKEN
```

Open the deployed address followed by `/admin`. Paste the same value and [finish setup](../start/getting-started.md). Test your passkey or password in a private window. Once you have a working sign-in, remove the setup secret:

```bash
npx wrangler secret delete BOOTSTRAP_TOKEN
```

If you lose access later, use [emergency recovery](../extras/security.md). Setting a new bootstrap secret will not sign you in to an existing site with active credentials.

## Enable uploads

If the deployment reports that it skipped R2, check that R2 is active and the token can create and access the bucket. Cloudflare may ask for billing details. In Inkstead, use the storage option in your website settings. For a manual installation, run the same deployment again without `--no-r2`. Check that the Worker has a `MEDIA` binding and try uploading a photo to a draft.

| Binding | Purpose |
| --- | --- |
| `SITE` | Required Durable Object for posts, accounts, settings and jobs |
| `MEDIA` | Optional R2 bucket for uploads and theme assets |
| `IMAGES` | Optional Cloudflare Images binding for resized images |

The supplied Worker configuration runs scheduled tasks every five minutes. If posts stay scheduled, check the cron trigger and [troubleshooting guide](../extras/troubleshooting.md).

## Maintain the site

Set the [public address](domains.md), make an [encrypted backup](../extras/backups.md) and check [how to update the Worker](../upgrading/index.md). R2 storage for live uploads and a separate backup destination serve different purposes. Keep a copy you can access if the hosting account becomes unavailable.
