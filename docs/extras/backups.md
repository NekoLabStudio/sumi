# Backups and restoration

Choose a portable ZIP if you want to take your writing elsewhere. For recovery after losing a website, set up encrypted backups with media and keep the recovery key somewhere you can reach without the site.

## Choose what to save

Open **Settings** and select **Backups**. The same web controls are available on Cloudflare Workers and self-hosted sites.

| Option | What you get | When to use it |
| --- | --- | --- |
| Download ZIP backup | Markdown, site settings, lists, uploaded media and custom themes | Move content or keep an editable copy |
| Download encrypted database snapshot | An encrypted `.enc` file without the media files | Restore database records when you already have the files |
| S3 or Google Drive | Encrypted snapshots and associated files stored by the site | Run backups on a schedule without a personal device |
| iCloud Drive in Inkstead | Encrypted backups saved through an Apple device | Manage and restore backups from Inkstead |

A ZIP can contain drafts, replies and unlisted lists. Keep it private. It does not preserve the whole database, your social identity keys or account credentials. To import a ZIP, see [Export and import](../start/commands.md#export-and-import).

## Save the recovery key first

Choose **Generate recovery key**. Save the value beginning with `sumi-bk-` in a password manager. Keep another copy somewhere independent of the backup destination. Sumi saves the public key it needs to make backups. It cannot recover the private key for you.

> **Warning:** If you lose every copy of the recovery key, you cannot decrypt those snapshots. If the original site still works, generate a new key and make a fresh backup. Keep old keys for as long as you keep their backups.

Encrypted snapshots include the site's ActivityPub and AT Protocol identity keys. Each destination has separate options for service credentials and owner sign-in details. Service credentials include connections such as GitHub and cross-posting. Owner details include your password hash, passkey records, authenticator secret and recovery code hashes.

Restoring saved owner details replaces the destination's sign-in details. Make sure you can use the original sign-in method. If you used the older combined credentials setting, check both options before your next backup.

## Set up S3 storage

Choose **Configure** beside S3. Enter the provider's endpoint, bucket, region and access keys. Use a separate folder prefix for each site. Record the prefix with the bucket name so you can find it on a replacement installation.

Choose **Save & test**. Run **Back up now** and check the snapshot list before relying on a schedule. Keep the associated encrypted files with the snapshots. Several snapshots can use the same files.

## Set up Google Drive

Choose **Connect** beside Google Drive. In your Google Cloud project, enable the Drive API and create a web OAuth client. Register the exact redirect address shown by Sumi, including the HTTPS domain and `/admin/settings/oauth/gdrive/callback`.

Enter the client ID, secret and folder name. Choose **Sign in with Google** and approve access to the account you want to use. Save the schedule and run **Back up now**. Record which account and folder you chose.

## Schedule and check backups

For S3 and Google Drive, enable scheduled backups for each destination. Choose an interval and decide how many snapshots to keep, how many days to keep them or whether to keep them indefinitely. For example, a daily schedule with the last 14 snapshots gives you about two weeks of restore points if every run succeeds.

Check the last successful run and any errors in **Backups**. Run a new backup after rotating your key. The first run with a new key can upload another copy of all your files. Allow for the extra storage and transfer.

## Use iCloud Drive with Inkstead

In your website's backup settings in Inkstead, generate a key or import an existing one. You can save a new key in iCloud Keychain. Keep a separate copy in case you lose access to your Apple Account.

Choose **iCloud Drive** and start a backup. The device downloads encrypted files from your website over HTTPS. Check that iCloud Drive is available and has enough space. To include credentials, first use the web admin to allow connected admin apps to export them in **Backups**. Rotating the key resets that permission.

Automatic backups run on the device where you enabled them. On iPhone and iPad, the system decides when background work runs. Check the latest snapshot before making a change you might need to undo.

## Restore a site

> **Warning:** Restoring replaces database records on the destination. Back up any newer work there first. Avoid running two public sites with the same social identity.

1. If you lost the original server, [set up a replacement](../start/getting-started.md). Enable media storage and confirm you have admin access.
2. For S3 or Google Drive, connect the original destination and folder. Leave scheduled backups off until you have checked the restore. Open the restore section and select a snapshot by date.
3. Check the snapshot and enter its recovery key. Choose **Restore site**. Sumi uses the key on your website for this restore and restores missing files before replacing database records.
4. Sign in again if necessary. Check the [public URL](../deployment/domains.md), a recent post, an older photo, your theme and your connected accounts. Reconnect services whose credentials you left out.
5. Check the backup schedule and make a fresh snapshot. Older snapshots may lack Bluesky media or theme files.

For an iCloud restore, connect the destination in Inkstead, open **iCloud Drive**, choose the original site and select the snapshot. Authenticate on your device or enter the original key. Inkstead decrypts the backup locally.

If you downloaded only an encrypted database file, put the matching media back in place and use **Restore from an encrypted snapshot file**. Select the file, enter its key and choose **Restore from file**.
