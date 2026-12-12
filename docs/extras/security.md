# Security, sign-in and recovery

Sumi protects your admin area and API with composable owner authentication: you can use passkeys, a username and password (with optional two-factor authentication), or both together.

## Passkeys

Passkeys (Face ID, Touch ID, 1Password, hardware security keys) are the quickest way to sign in. Register one or more passkeys under **Settings** -> **Sign-in & security** -> **Passkeys**.

> **Tip:** Register passkeys on at least two devices (or save one in a synced password manager) so losing one device never locks you out.

## Username, password and 2FA

Under **Settings** -> **Sign-in & security** -> **Username & password**, you can set a username and password (stored with PBKDF2-SHA256 at 100,000 iterations and per-user salts).

Once a password is set, you can enable **Two-factor authentication (TOTP)** by scanning the QR code in any authenticator app. Sumi generates eight single-use recovery codes when you turn 2FA on; store them somewhere safe.

Sumi refuses to remove your last remaining sign-in method so you cannot accidentally lock yourself out from the UI.

## Rate limiting

Failed password, TOTP and recovery attempts are rate-limited per IP and username (10 failed attempts within 15 minutes temporarily lock further attempts for 15 minutes).

## Emergency recovery if you get locked out

### Self-hosted sites

From a shell on your server, generate a 15-minute single-use browser recovery link:

```bash
sumi auth recover --data-dir ./data --site-url https://example.com
```

Or reset your password (and optionally disable 2FA) directly in the terminal:

```bash
sumi auth reset-password --data-dir ./data --disable-2fa
```

### Cloudflare Workers sites

If you set up your site on Cloudflare through Inkstead, open **Website Settings** -> **Cloudflare Hosting** -> **Recover Admin Access** (or use **Recover Admin Access** inside **Connect Existing Website** if you are on a new device). Inkstead uses your Cloudflare API token to inject a temporary recovery secret, opens a single-use browser link straight to your security settings and cleans up the secret immediately afterwards.

## Connected apps (IndieAuth and Micropub)

Sumi supports IndieAuth (PKCE) and Micropub so apps like Inkstead, iA Writer, MarsEdit or Quill can connect by entering your website URL. You can review and revoke connected app tokens at any time under **Settings** -> **Connected apps**.

When an app connects, the approval screen lists what it will be able to do. Writing apps get permission to publish, edit and upload. An app that asks for full access can do anything you can, including changing settings, sign-in and security, so keep that for apps you use to run your site.

Apps without full access can still format posts with Markdown, but any HTML they send is shown as text rather than run as part of your site.
