# Bluesky

You can host your Bluesky account on your own domain and keep reading and replying in a Bluesky app. Sumi calls this **Atmosphere** in the web admin. Your site acts as the personal data server (PDS) that stores your account's records and media.

If you only want to share links with an existing account, [connect Bluesky for cross-posting](syndication.md) instead. You can leave the account with its current provider.

## Prepare your domain

Use a [public HTTPS domain](../deployment/domains.md) you intend to keep. Sumi disables Atmosphere on `workers.dev` addresses. On your own server, check that the proxy supports WebSocket connections. Set up [media storage](../deployment/cloudflare-workers.md#enable-uploads) and [backups](../extras/backups.md) before transferring an account.

## Start a new account

Open **Social** in the web admin and enable **Atmosphere**. Check the handle, choose whether to publish Bluesky posts and click **Save social settings**. If you want to keep an existing account and its followers, use the transfer steps below before posting.

Sumi sets up the signing key and account records. Check `/.well-known/atproto-did` on your site for your account identifier. Sumi asks the relay to index your account. It can take time for other services to show new posts.

## Transfer an existing account

Make a copy of your old account's data first. Keep access to its email address. There can be two different email codes during the move.

> **Warning:** If you skip media, photos, videos, your avatar and your banner may stop loading after the move. Enable storage and resolve any failed downloads before completing the transfer.

### Import your account

1. In **Social**, expand **Move an existing Bluesky account here** under **Atmosphere**.
2. Enter your current handle or email and your main Bluesky password. An app password cannot authorise the move. If prompted, enter the email sign-in code.
3. Choose **Import account and send transfer code**. Sumi copies the repository and media, links matching posts and imports follows. It also tries to copy private preferences if the old server provides them.
4. Check the result. If the import reports missing files, retry this step before using the transfer code.

Your old provider still hosts the active account at this stage. A handle ending in `.bsky.social` changes to your site domain during the move. Check the proposed handle before continuing.

### Finish the transfer

Enter the transfer code from the second email and choose **Finish transfer**. This changes where the account is hosted. Sumi activates the account on your site, asks the previous server to deactivate its copy and notifies the relay.

Sign in using your new hosting address. Check your profile, an older post with media and your following list. Make a new encrypted backup once you have verified the transfer.

## Sign in to a Bluesky app

Choose the custom hosting provider option and enter your site URL, such as `https://example.com`. Enter your handle and approve the request on your site using your Sumi passkey or password.

If the old session is still open in the app, check which provider it uses. See [Troubleshooting](../extras/troubleshooting.md) if sign-in or indexing fails.

## Save a copy or move away

Use **Download backup** in the Atmosphere settings to save a `.car` file containing repository records. Keep separate copies of the media and [encrypted site backups](../extras/backups.md). The repository file alone cannot restore a whole website.

### Transfer your account to another provider

Start the transfer at the new provider. Enter your current site URL, your handle and your PDS password (configured with `PDS_PASSWORD`). Never give another provider a website admin token. Keep Atmosphere enabled until the transfer finishes.

For a `did:plc` account, the new provider requests a verification code. Open **Social → Atmosphere** in the web admin or the Atmosphere settings in Inkstead. The code appears there instead of arriving by email. Enter it only at the provider where you started the transfer. It expires after ten minutes, and requesting another code replaces it.

For a `did:web` account, no transfer code is issued. Check that your new provider supports this type of identity. You need to arrange for your domain to serve the updated DID document at `/.well-known/did.json` with the new provider’s signing key and service address. The embedded server does not make this change automatically.

Once your account is inactive on Sumi, connect Bluesky under [cross-posting](syndication.md) with an app password from the new provider if you still want to share website posts.
