# Domains and HTTPS

Choose the address you want readers to keep. Your feeds, links and social identity use it. Set up HTTPS before registering a passkey on that address.

## Connect a Cloudflare Worker

In the Cloudflare dashboard, open your Worker under **Workers & Pages**. In **Settings**, open **Domains & Routes** and add a custom domain such as `blog.example.com`. If you used Inkstead, you can also manage the domain in your site's Cloudflare hosting settings.

Check any existing DNS records before replacing them. Keep the old site available until you can load the new one over HTTPS. Sumi requires a custom domain to host [Fediverse](../social/fediverse.md) or [Bluesky](../social/bluesky.md) accounts on Workers.

## Put a reverse proxy in front of Sumi

For a [self-hosted site](../self-hosting.md), point your domain at your server. A reverse proxy accepts HTTPS requests and passes them to Sumi on a private port. For Caddy on the same machine, replace the domain in this Caddyfile:

```text
blog.example.com {
    reverse_proxy 127.0.0.1:3000
}
```

Start or reload Caddy. Allow public access to ports 80 and 443. Keep Sumi's port 3000 private. If the proxy is in a separate container, use a private container network and the Sumi service name instead of the proxy's own loopback address.

Set `SUMI_TRUST_PROXY=1` in the Sumi service or container environment and restart it. The proxy must supply the original scheme and append the visitor's address to `X-Forwarded-For`. Sumi uses the last address to distinguish visitors for sign-in limits.

> **Warning:** Only trust forwarded headers when all public traffic goes through the proxy. If you host a Bluesky account, also check that the proxy passes WebSocket upgrades for `/xrpc/com.atproto.sync.subscribeRepos`.

## Confirm the public URL

In **Settings**, open **General**, expand **Address & URLs** and set **Public URL** to the HTTPS address. Keep the Worker variable `SITE_URL` or your server's `--site-url` setting consistent with it.

Open the homepage and follow a post link from `/feed.xml`. Check that both use the chosen domain and that `/admin` lets you sign in.

## Before changing an existing domain

Make a [backup](../extras/backups.md) and test a second sign-in method first. A passkey registered on a `workers.dev` address will not sign you in on your custom domain. Register a new passkey there and test it before retiring the old address.

If people already follow your social account, review the account transfer instructions first. Changing **Public URL** alone does not move followers to a different identity.
