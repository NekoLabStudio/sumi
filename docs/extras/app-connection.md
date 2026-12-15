# Connecting apps

You can write in Inkstead or another compatible app while publishing to the same website. Each connection has its own permissions and can be revoked separately.

## Connect Inkstead

1. Open your site's `/admin` address in a browser. Check that you can sign in with a passkey or password.
2. In Inkstead, choose the option to sign in to an existing website. Enter the public address, such as `https://blog.example.com`. Leave off `/admin`.
3. Check the site name and address Inkstead finds. Choose **Sign In to Website**.
4. Sign in on your website when prompted. Review the permissions, approve the connection and return to Inkstead.

Open the site's posts and save a draft. Check that it appears in **Posts** under **Drafts** in the web admin. If you created the site through Inkstead, it may already be connected.

Inkstead requests admin access because it can manage your site, including backups and sign-in methods. Only approve a request you started. If you cannot sign in, use [account recovery](security.md).

## Connect a writing app

An app that supports IndieAuth and Micropub can discover where to sign in and send posts from your homepage. Enter your site address, then approve the permissions you need. An app that only creates posts usually needs less access than one that edits or deletes them.

Apps without admin access can use Markdown. Sumi treats raw HTML they add as text. If discovery fails after a theme change, compare the links in your layout with the [template reference](../developers/templates.md).

## Manage access

Open **Settings** and choose **Connected apps**. Select **Revoke** beside an app you no longer use. The connection will need fresh approval to work again. Published posts stay on your site.

For software that accepts a token, expand **Create a manual access token**. Give it a recognisable name, choose **Create token** and copy it into the app's private credential store. Prefer browser approval when available so you can review the requested permissions.

For scripts, see the [command reference](../start/commands.md). For an assistant that connects to your site, see [API and MCP](../developers/api.md).
