# Fediverse

People on services such as Mastodon and Pixelfed can follow your website and reply to posts. Your site has its own handle, such as `@sam@example.com`. You can also [share posts with an existing Mastodon account](syndication.md) without moving it.

## Choose your handle

Use a [custom domain](../deployment/domains.md) first. Sumi disables Fediverse hosting on `workers.dev`. Once you have followers or federated posts, Sumi locks the handle and its domain.

1. Open **Social** in the web admin and enable **Fediverse**.
2. Enter the name part of your handle. For `@sam@example.com`, enter `sam`.
3. Check the domain, click **Save social settings** and copy the resulting handle.
4. Search for the full handle from a Mastodon account. Check the profile before sharing the address.

Sumi uses ActivityPub to exchange posts with other servers. A note includes its text and attached media. An article gives readers the title and a link to the full post. Open **Replies** to read and moderate incoming replies.

## Use the parent domain for your handle

If your website lives at `blog.example.com` but you want `@sam@example.com`, expand **Advanced** under **Fediverse** and set **Custom handle domain** to `example.com` before federating.

On `example.com`, redirect `/.well-known/webfinger` to `https://blog.example.com/.well-known/webfinger`. Preserve the full query string, including the account being looked up. Test the handle again from another server.

## Move an existing account here

You can import posts and follows without transferring followers straight away. Make a copy of the old account's export first.

### Import and link the old account

Open **Social**, then **Fediverse** and **Move an existing Fediverse account here**. Sign in to your old server to import recent public posts, media and follows. Sumi supports this sign-in flow for Mastodon, GoToSocial, Pixelfed, Pleroma and Akkoma.

For a longer history, upload an ActivityPub export ZIP or the individual `outbox.json` and `following_accounts.csv` files. Direct messages and followers-only posts are skipped. If you want to leave your old posts where they are, link the old handle without importing them.

Check the linked account, imported posts and media. Finish any remaining imports before transferring followers.

### Transfer followers

> **Warning:** Completing the move can lock the old account. Check that you can sign in to Sumi and that the new handle resolves first.

Open the migration settings on the old server and enter your new Sumi handle. Your old server checks that the new profile links back to it and asks other servers to move their follows. Those servers decide when to process the request.

## Move away from Sumi

1. Add the Sumi handle as an alias on the new account. In Mastodon, look under **Preferences**, **Account** and **Moving from a different account**.
2. Under **Fediverse** in Sumi, choose **Download following list**. Import the CSV on the new server if you want to follow the same people.
3. Open **Move this account somewhere else**, enter the destination handle and choose **Move account**.

Sumi checks the alias, marks the profile as moved and notifies followers' servers. Your posts stay on your website. Use [cross-posting](syndication.md) to share future posts through the new account.

**Undo move** removes the redirect on your Sumi profile. Followers who already moved stay with the new account.
