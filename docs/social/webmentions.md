# Webmentions

A Webmention tells another website that you have linked to it. For example, you can publish a response on your own blog and let the author of the original article know where to find it.

## Turn on replies from websites

Open **Social** and enable **Replies from other sites**. Save the settings. The built-in layouts advertise your site's `/webmention` endpoint. If you use a custom layout, check the [discovery links](../developers/templates.md#discovery-links).

## Send a Webmention

Link to the original public address in a [post](../start/writing-posts.md). When you publish, Sumi looks for a Webmention endpoint on that page. If it finds one, it sends the addresses of your post and the page you linked to.

Sumi can also notify sites when you edit or delete a post. The other website decides whether to display the mention. Some sites have no Webmention support.

## Review a reply

When another website sends a Webmention, Sumi fetches the source page and checks that it links to the published page on your site. Verification runs in the background.

Verified replies and mentions are approved automatically. Open **Replies** to read them and hide or delete unwanted replies. Sumi ignores likes and reposts received through this endpoint. If a later check finds that the source page is gone or the link has been removed, Sumi removes the mention.

If a reply is missing, open the source page while signed out. Check that it is public and links to the right address. If you recently changed themes, check that the post template displays replies. See [Troubleshooting](../extras/troubleshooting.md) for background job checks.
