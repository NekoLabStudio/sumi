# Bluesky (ATProto PDS)

Sumi includes a portable single-user ATProto Personal Data Server (PDS) built directly into both the Cloudflare Workers and self-hosted runtimes. When enabled, your domain hosts your own Bluesky identity, repository and media blobs with zero external hosting fees.

## Turning it on

Open **Social & Federation** in `/admin` and toggle **Bluesky (ATProto PDS)** on, then click **Save social settings**.

Sumi creates your signing key, initialises your repository and serves your handle verification at `/.well-known/atproto-did`, your DID document and the full `com.atproto.*` XRPC and `subscribeRepos` firehose endpoints. It also notifies the Bluesky relay (`requestCrawl`) so your posts appear on Bluesky immediately.

> **Note:** When the embedded Bluesky PDS is enabled, Sumi hides Bluesky from outbound cross-posting so your posts are not duplicated.

## Signing into Bluesky apps with your Sumi PDS

Sumi implements ATProto OAuth 2.1 (PKCE, DPoP and PAR) backed by your Sumi admin sign-in. In the official Bluesky app or any compatible client:

1. Choose **Custom hosting provider** and enter your site URL (for example `https://example.com`).
2. Enter your handle (your domain).
3. Approve the sign-in with your Sumi passkey or password.

## Backing up your repository

Click **Download backup** under the Bluesky section in `/admin/social` at any time to download a standard `.car` repository snapshot. You can import that CAR file into any other ATProto PDS if you ever decide to move.

## Moving an existing Bluesky account to Sumi

Expand **Move an existing Bluesky account here** in `/admin/social` and follow the two steps:

1. Enter your current Bluesky handle (or email) and main account password, then click **Import account and send transfer code**. Sumi resolves your current PDS automatically, imports your repository, media blobs, private Bluesky preferences and follows while keeping your old account untouched, and emails a confirmation code from Bluesky. If your current handle ends in `.bsky.social`, Sumi switches it to your site domain automatically because `.bsky.social` handles only resolve on Bluesky's own servers. If your account uses Bluesky email 2FA, Sumi prompts for that sign-in code automatically.
2. Paste the confirmation code from Bluesky's email and click **Finish transfer**. Sumi preserves your existing PLC recovery keys, re-signs your repository head with Sumi's signing key, activates your account on your site, deactivates the old PDS and notifies the Bluesky relay.

> **Note:** Bluesky requires your main account password (not an app password) to authorise a PDS transfer. Sumi uses it only for the migration session and never stores it. Enable media storage (R2 or local disk) before migrating an account with images or videos. Once migrated, Sumi proxies `app.bsky.*` and `chat.bsky.*` requests so you can sign directly into `bsky.app` with your own PDS, and implements full migrate-out endpoints (`getServiceAuth`, `signPlcOperation` and paginated `listBlobs`) so you can leave for another PDS at any time.

## Moving your account somewhere else

If you move your Bluesky account from Sumi to another PDS, the new PDS switches off your account on your site and Sumi stops publishing to Bluesky itself. To keep sharing new posts there, connect Bluesky under cross-posting in `/admin/social` with your handle and an app password from your new PDS.
