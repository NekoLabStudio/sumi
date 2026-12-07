# Fediverse (ActivityPub)

Sumi includes native ActivityPub support powered by Fedify. When turned on, your website becomes a Fediverse account that anyone on Mastodon, Pixelfed, GoToSocial, Misskey or Threads can follow directly without a separate server.

## Turning it on

Open **Social & Federation** in `/admin` and toggle **Fediverse (Mastodon & friends)** on. Choose your handle (for example `you` on `example.com` gives `@you@example.com`) and click **Save social settings**.

Sumi generates and stores your actor's RSA and Ed25519 keys in SQLite automatically and starts serving WebFinger (`/.well-known/webfinger`), NodeInfo and your ActivityPub actor profile.

## How posts federate

- **Untitled notes** publish as full-text ActivityPub Notes with all attached photos, videos and alt text.
- **Titled articles** publish with the article title and a canonical link back to your site so readers can open the full piece.
- **Replies and likes** arriving at your inbox appear under **Replies** in `/admin` (and in Inkstead's **Replies** view) for moderation.

> **Note:** When native Fediverse federation is enabled, Sumi hides Mastodon from outbound cross-posting so your posts are never published twice.

## Using a different handle domain

If your blog lives at `blog.example.com` but you want your handle to be `@you@example.com`, expand **Advanced: custom handle domain** under Fediverse in `/admin/social` and enter `example.com`.

Then redirect `https://example.com/.well-known/webfinger` to `https://blog.example.com/.well-known/webfinger` (preserving the query string). Sumi handles the rest automatically.

## Moving an existing Fediverse account to Sumi

To bring your followers, posts and following list from Mastodon, GoToSocial, Pixelfed, Pleroma, Akkoma or another ActivityPub server to your Sumi site:

1. In Sumi, open **Social** -> **Fediverse** -> **Move an existing Fediverse account here**.
2. Under **1. Import and link your old account**, sign in with your server (for Mastodon, GoToSocial, Pixelfed, Pleroma or Akkoma) to pull your recent public posts, media and follows and link your old account automatically. For larger histories or other ActivityPub servers, upload an ActivityPub export `.zip` archive (or individual `outbox.json` and `following_accounts.csv` files), or link your handle directly without importing posts. Direct messages and followers-only posts are skipped automatically.
3. Under **2. Transfer your followers**, open your old server's account migration settings and enter your new Sumi handle. Do this last, because completing the move locks your old account. Your old server verifies the `alsoKnownAs` link and transfers your followers automatically.
