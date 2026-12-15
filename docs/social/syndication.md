# Cross-posting

Cross-posting sends a copy of a new website post to an account you already use. Choose the accounts in **Social** under **Cross-posting**. If you want people to follow the website itself, see [Fediverse](fediverse.md) or [Bluesky](bluesky.md).

## Connect an account

Choose **Connect** beside the service. Sumi saves the connection in the website database. After connecting, select the destinations you want to use and choose **Save social settings**.

### Mastodon and Pixelfed

Enter the server domain, such as `mastodon.social`, and choose the sign-in button for that service. Check the account in the browser before approving. Use a photo post to test Pixelfed.

### Bluesky

Use your handle and an app password issued by your provider. Keep your main password for signing in or [transferring an account](bluesky.md#transfer-an-existing-account).

Sumi skips a separate Mastodon or Bluesky delivery when the site already publishes there through its own active account. After moving that account elsewhere, you can connect the new account here.

### Flickr

Create a [Flickr app key](https://www.flickr.com/services/apps/create/apply/). Enter its key and secret and choose **Sign in with Flickr**. Publish a photo to test the connection. Sumi uses the post text as the photo description. Comments on shared Flickr photos can appear in **Replies**, where you can answer them.

### Buffer

Sign in with Buffer through Inkstead or use **Sign in with Buffer** in the web admin if the server has `BUFFER_CLIENT_ID` configured. Alternatively, paste a personal API key. Choose the specific channels you want. If you have two accounts on the same network, check their names before saving.

Sumi renews a Buffer sign-in automatically when it can. If you see **Reconnect Buffer**, sign in again and check the selected channels. Reconnect disconnected channels in Buffer first. For a personal API key, Sumi warns you during the last 30 days of its expected one-year lifetime.

## Check a delivery

Publish a post you are happy to share. Open the published post in the editor and check the delivery status in the sidebar. Buffer may accept the post before the network supplies its link. Wait for the status to update before trying again.

Automatic sharing happens on first publication, including scheduled publication. Editing a published post does not resend it. Use **Share now** to send a previously unshared post or retry a missing destination after fixing its connection.

If a writing app sends an empty list of destinations, Sumi skips cross-posting for that post. If the app leaves the choice out, Sumi uses the site's defaults. Your site's own federation settings apply separately.

## Reply on the original network

Sumi tries to find the post you are answering on the destination network. If it cannot find the original, it skips the reply so it does not appear as a separate post.

Check **Sent** in **Replies**. If Mastodon needs additional permission to look up the original, reconnect Mastodon in **Social** and choose **Retry** beside the reply. For replies between websites, see [Webmentions](webmentions.md).
