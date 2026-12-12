# Hosting on Cloudflare Workers

Cloudflare Workers is the easiest way to host Sumi with zero servers to maintain. Your entire site runs inside a single SQLite Durable Object with R2 media storage and fits comfortably inside Cloudflare's free tier for personal blogs.

## Option 1: One-tap setup in Inkstead

If you use Inkstead on iPhone, iPad or Mac, tap **Create Website** -> **Host on Cloudflare (Free Tier)** and sign in with Cloudflare. Inkstead creates your R2 bucket, uploads the signed `sumi-worker.js` bundle with the Durable Object and Images bindings configured, attaches your custom domain or `workers.dev` address and connects your site automatically.

From Inkstead's **Website Settings**, you can later attach or change a custom domain, enable photo storage or run emergency admin recovery if you ever lose your passkey. Inkstead also keeps your Cloudflare Worker up to date automatically in the background without storing Cloudflare credentials on your website server.

## Option 2: Deploying from the command line

You need a free Cloudflare account and Wrangler authenticated locally (`npx wrangler login`). From a Sumi checkout, run:

```bash
sumi deploy
```

Sumi creates the R2 bucket declared in `wrangler.jsonc` (if it does not already exist), prompts to set a one-time `BOOTSTRAP_TOKEN` secret on first deploy and publishes the Worker.

## Bindings and configuration

Sumi uses one required Cloudflare binding and two optional ones in `wrangler.jsonc`:

| Binding | Type | Purpose |
| --- | --- | --- |
| `SITE` | SQLite Durable Object (`SumiSiteObject`) | Stores posts, settings, sessions, jobs, ActivityPub state and ATProto repo |
| `MEDIA` | R2 Bucket (optional) | Stores uploaded photos, videos and generated image variants |
| `IMAGES` | Cloudflare Images (optional) | Generates resized WebP/JPEG variants outside Worker memory limits |

> **Note:** Cloudflare R2 includes 10 GB of free storage every month, but Cloudflare requires activating R2 once in your dashboard (with a payment card on file) before buckets can be created. If R2 is not activated yet, both Inkstead and `sumi deploy` deploy your site cleanly without `MEDIA` so writing, feeds and federation work immediately. The first time you upload a photo or video, Sumi and Inkstead guide you through enabling R2 without affecting existing posts.

A cron trigger every five minutes (`*/5 * * * *`) publishes scheduled posts and prunes abandoned media uploads automatically.

## Adding a custom domain

In the Cloudflare dashboard, open **Workers & Pages**, choose your Sumi worker, go to **Settings** -> **Domains & Routes** and add your domain (for example `example.com` or `blog.example.com`). Cloudflare provisions the DNS record and TLS certificate automatically.

Update `SITE_URL` in your Worker's variables (or **Settings** -> **Advanced site settings** in `/admin`) to match your custom domain.

> **Warning:** WebAuthn passkeys are bound to the hostname they were registered on. After moving from a `*.workers.dev` address to your custom domain, register a new passkey on the custom domain under **Settings** -> **Sign-in & security**.

## Updating your Worker

Sumi checks daily for newer compatible `3.x` releases and shows a quiet notice in **Settings** -> **Website updates** when one is available. You can update in two ways:

- **Automatically in Inkstead:** Inkstead checks for compatible `3.x` releases automatically and updates your Worker using your Keychain Cloudflare sign-in, preserving all bindings and running database migrations immediately. You can also trigger an update anytime under **Website Settings** -> **Update Sumi engine**.
- **From the terminal:** Run `sumi update worker` (either against a logged-in `--site` or with `--account-id`, `--worker-name` and `--cf-token`) without needing Wrangler installed.

## Cleaning up `BOOTSTRAP_TOKEN`

The bootstrap token stops working by itself once your site has a passkey, a password or an app token. Delete the secret from your Worker too, so it is not left behind (`npx wrangler secret delete BOOTSTRAP_TOKEN`). Inkstead removes it automatically as soon as setup finishes.
