# Cross-posting and Webmentions

Beyond native Fediverse and Bluesky federation, Sumi can cross-post your new posts to social networks automatically and exchange replies with other indie websites via Webmentions.

All cross-posting credentials are stored privately in your Sumi database and configured straight from `/admin/social` or Inkstead's **Website Settings** (no Cloudflare secrets or config files needed).

## Connecting accounts

Open **Social & Federation** in `/admin` and scroll to **Cross-posting**. Click **Connect** beside any service to set it up:

| Service | How setup works |
| --- | --- |
| **Mastodon** | Enter your server domain and click **Sign in with Mastodon** (one-click OAuth). Hidden automatically when native Fediverse is on. |
| **Pixelfed** | Enter your server domain and click **Sign in with Pixelfed** (one-click OAuth). |
| **Bluesky** | Enter your handle and a dedicated Bluesky app password. Hidden automatically when the embedded Bluesky PDS is on. |
| **Flickr** | Enter your Flickr app key and secret, then click **Sign in with Flickr** to complete 3-legged OAuth. Comments on syndicated Flickr photos also sync into your **Replies** inbox, and you can reply back to them. |
| **Buffer** | Sign in with Buffer OAuth (one tap in Inkstead, or in the web admin when `BUFFER_CLIENT_ID` is set) or paste a Personal API key. Sumi loads your connected Buffer channels (X, LinkedIn, Threads, Facebook, Instagram, Pinterest, TikTok, YouTube) automatically so you can tick the ones you want. |

> **Note:** Buffer OAuth connections refresh tokens automatically in the background with single-use refresh token rotation. If you connect with a Personal API key instead, Buffer keys expire after 365 days and Sumi warns you in both the web admin and Inkstead starting 30 days before expiry.

## Automatic cross-posting and retries

When you publish a post, Sumi queues background jobs for each enabled target and retries automatically with exponential backoff if a network is temporarily unavailable. You can view the delivery status of each network in the editor sidebar on any published post.

Buffer sends a post to the network a moment after Sumi hands it over, so the link to it (on X, say) appears in the sidebar a few minutes later. If Buffer can't send it, the network shows as failed there with Buffer's reason.

Each post is shared once, when it is first published. Editing it later updates your website but doesn't post it again. To share a post that was never cross-posted (one written before you connected a network, say), or to try a network again after fixing its connection, click **Share now** in the editor sidebar.

### Cross-posting replies

A reply is only cross-posted to a network that can see the post it answers, so it never appears there out of context. A reply to a Bluesky post goes to Bluesky, and a reply to a Fediverse post goes to Mastodon. If a reply shows Mastodon as skipped and hovering over it asks you to reconnect, click **Connect** beside Mastodon again (finding the post being answered needs a permission that older connections don't have), then click **Retry** beside the reply under **Replies**, **Sent**. Retry also works for any reply that failed to cross-post.

## Replies from other sites (Webmentions)

Toggle **Replies from other sites (Webmentions)** on under **Social & Federation** to advertise your Webmention endpoint (`<link rel="webmention">`) on every page.

- **Outbound:** When you publish, edit or delete a post that links to another site, Sumi discovers that site's Webmention endpoint and notifies it automatically.
- **Inbound:** Incoming Webmentions are verified against the source page before being stored, and wait in **Replies** -> **Pending** until you approve or hide them.
