# Getting started

You can try Sumi on your computer before choosing where to host it. If you already have a website address and want to publish there, start with the hosting options below.

In this guide you will learn:

- how to try Sumi locally
- where to host your website
- how to sign in and publish your first post

## Try Sumi on your computer

If you have [installed the v3 command](../self-hosting.md), open a terminal in a folder where you want to keep your site and run:

```bash
sumi serve --data-dir ./data
```

Leave the terminal open. Visit [the local admin](http://127.0.0.1:3000/admin) and paste the initial admin token printed on first start. If you are working from source, follow the [README](https://github.com/NekoLabStudio/sumi/blob/v3/README.md#try-v3-locally) to build the CLI first.

This site is only available on your computer. Press Ctrl+C to stop it. Run the same command in the same folder to return to it. To take your writing to another installation, see [Backups and restoration](../extras/backups.md).

## Choose where to host your site

[Cloudflare Workers](../deployment/cloudflare-workers.md) runs Sumi in your Cloudflare account. You can set it up in Inkstead or from the terminal. You need R2 for uploads and a custom domain to host a Fediverse or Bluesky account.

[Self-hosting](../self-hosting.md) lets you run Sumi on your own server with a standalone executable or Docker. You manage HTTPS, storage and updates. Choose a [public address](../deployment/domains.md) before registering passkeys or announcing your social accounts.

## Set up your site

Open `/admin` on the site you started. With a manual Cloudflare deployment, use the `BOOTSTRAP_TOKEN` you set after deployment. Inkstead guides you through setup in the app.

In the web admin, complete the following steps:

1. Give your site a name and a short description.
2. Choose a [theme and accent colour](themes.md). You can change both later.
3. Register a passkey or set a username and password. You can also set up an authenticator app.
4. Choose whether to connect to the Fediverse, Bluesky or Webmentions. You can leave these off and return to **Social** later.

> **Warning:** The initial admin token printed by the standalone server stays valid until revoked. Test your new sign-in in a separate private window, then revoke **Initial admin token** in **Settings** under **Connected apps**. A configured `BOOTSTRAP_TOKEN` follows [different rules](../extras/security.md).

## Publish your first post

Choose **Write**. Leave the title blank and type a short note. Click **Publish** and open the homepage in another tab. If you are testing on a public site, choose **Save draft** instead until the post is ready for readers.

On a public site, share the link to `/feed.xml` with anyone who wants to subscribe by RSS. Sumi also publishes a JSON Feed at `/feed.json`.

Next, [add photos, schedule a post or create an About page](writing-posts.md).
