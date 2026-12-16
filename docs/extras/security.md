# Sign-in and recovery

If you are locked out, try another registered passkey or a recovery code first. If neither works, you can regain access through the server or Cloudflare account that runs your site.

## Set up a second way in

Open **Settings** and choose **Security**. You can register more than one passkey, set a username and password or use both methods. Test a new method in a private browser window while your original session is still open.

A passkey belongs to the address where you registered it. Before [changing domains](../deployment/domains.md), check that you can sign in another way.

Once you have a password, enable two-factor authentication and scan the QR code with an authenticator app. Save the eight single-use recovery codes somewhere you can reach without your phone. If you lose the phone, enter one of those codes in place of the authenticator code. Generating new codes replaces the previous set.

## Retire the setup credential

How you started Sumi determines what to do after setup.

| Credential | What happens after setup |
| --- | --- |
| **Initial admin token** printed by the standalone server | Stays valid until you revoke it in **Settings** under **Connected apps**. Test your new sign-in first. |
| `BOOTSTRAP_TOKEN` or `--bootstrap-token` you supplied | Works only while the site has no active token, password or passkey. Remove it from your deployment after setup. |
| A link from `sumi auth recover` | Works once and expires after 15 minutes. |

Treat the first server logs as private. A person with an active admin token can change your sign-in settings. Review [connected apps](app-connection.md) if you think someone else has seen a token.

## Recover a self-hosted site

Run the following command on the server. Use the same data directory as the running site. If you point Sumi at an empty directory, the recovery link will refer to a different database:

```bash
sumi auth recover --data-dir /var/lib/sumi --site-url https://example.com
```

For the [Compose installation](../self-hosting.md), run the command in the existing container:

```bash
docker compose exec sumi sumi auth recover --data-dir /data --site-url https://example.com
```

Open the printed link or paste its token into `/admin/recover`. Register a new sign-in method and test it. Keep the link out of screenshots and support requests.

If you need to reset your password and have also lost your authenticator, run this command and enter the new password at the prompt:

```bash
sumi auth reset-password --data-dir /var/lib/sumi --clear-2fa
```

Omit `--clear-2fa` to keep the authenticator requirement. If you cleared it, set it up again and save the new recovery codes.

## Recover a Cloudflare site

In Inkstead, open your website's Cloudflare hosting settings and choose **Recover Admin Access**. If the site is not connected, enter its address and choose **Locked out? Recover with Cloudflare**. Select the account and Worker that host the site, then follow the prompts to reconnect.

If you manage the Worker yourself, check the account and Worker name in your deployment checkout. Generate a fresh random value in a password manager and enter it at the prompt:

```bash
npx wrangler secret put RECOVERY_TOKEN
```

Open `https://example.com/admin/recover` on your own domain and paste that value. Once you regain access, remove the temporary secret:

```bash
npx wrangler secret delete RECOVERY_TOKEN
```

Sumi records use of that value. Generate a different value for any later recovery. Check your sign-in methods and revoke any unfamiliar app tokens.

## If sign-in is temporarily blocked

Sumi limits password and authenticator attempts by address and across the owner account. Recovery has a separate address limit. Wait 15 minutes before trying again. If unrelated visitors repeatedly hit the same limit, check the [reverse proxy settings](../deployment/domains.md).
