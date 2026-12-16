# Troubleshooting

Start by opening `/api/v1/health` on the affected domain. If it returns `"ok":true`, Sumi is responding. If it does not, check the Worker deployment or server logs before changing your account settings.

## I cannot sign in

Check the address in the browser, including any `www` prefix. Try a second passkey, a password or an unused recovery code. If you have lost them, follow [Sign-in and recovery](security.md). Repeated attempts can temporarily block sign-in.

If the website works but Inkstead cannot connect, enter the public homepage address again. Check that the browser opens the expected domain and approve the request there. After a theme change, check the [discovery links](../developers/templates.md#discovery-links).

## My site looks empty after a restart

Check the server's data directory or Docker volume before completing setup again. Sumi creates a new database if it starts in an empty directory. Look for the original `sumi.sqlite` and matching media. Stop the new process and restart with the original directory. If the original files are gone, [restore a backup](backups.md#restore-a-site).

## Uploads or custom themes fail

On Cloudflare, check the Worker has a `MEDIA` binding connected to the right bucket. [Enable R2](../deployment/cloudflare-workers.md#enable-uploads) if necessary. On your own server, check that the service account can write to the media directory or bucket. Try a small photo in a draft before retrying a large upload.

## A scheduled post has not appeared

Check the post status, date and site time zone. On Workers, check the five-minute cron trigger. On a self-hosted site, check the process stayed running. After [connecting the CLI](../start/commands.md#connect-to-a-remote-site), check the selected site and run due jobs if you are ready for queued work to go out:

```bash
sumi site info
sumi jobs run
```

## A cross-post is missing

Open the published post and read the delivery status. A Buffer link can appear after the network accepts the post. If Buffer needs a new sign-in, reconnect it and check which channels are selected. For a failed destination, use **Share now** after correcting the problem. Editing the post alone does not resend it. See [Cross-posting](../social/syndication.md).

## An account transfer stopped

For [Bluesky](../social/bluesky.md), check whether you are being asked for a sign-in code or a transfer code. If media failed to download, fix storage and retry the import before completing the transfer. If the transfer already completed, check your profile at the new provider before attempting another import.

For the [Fediverse](../social/fediverse.md), check that the linked old account and new handle are correct. Finish importing before moving followers. If discovery fails, test the full handle from another server.

## A GitHub theme has not changed

Check that the active theme uses the expected repository, branch and folder. In **Appearance**, choose **Sync** and read any error on the theme card. Check read access to private repositories. If the layout opens with no post content, check that `layout.liquid` includes `{{ content }}`. Use the [local theme checker](../developers/building-a-theme.md#check-the-result) before trying again.

## A backup cannot be opened

Match the snapshot date with the key you used when you created it. Check the original folder or bucket prefix and the account you connected. If you still have access to the site, take a new backup before changing the destination or rotating a key. See [Backups and restoration](backups.md).
