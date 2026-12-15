# Writing posts and pages

Use a post for something you want readers to see in their feed. Use a page for information they might want to find again, such as your contact details.

In this guide you will learn:

- how to publish an article, note or page
- how to format text, add media and organise posts
- how to save a draft or schedule a post

## Choose a format

Open **Write** in the web admin. Give the post a title to publish an article or leave it blank for a note. Your [theme](themes.md) decides how much of each post to show on the homepage.

For an About page, open **Pages** and click **New page**. Give it the slug `about` to publish it at `/about/`. Pages stay out of your timeline and post feeds.

## Format your writing

Press Enter once to start a new line and twice to start a new paragraph. This keeps a photo caption or poem together on your site, in feeds and in the full text of shared notes.

Try this example in the editor:

```markdown
A morning walk in **Nara**.

Nikon F2
Kodak Portra 400

[More photographs](/photos/)
```

The camera and film appear on separate lines in one paragraph. Replace `/photos/` with a link to a page on your site.

To choose where a preview ends, put `<!-- more -->` on a line by itself between paragraphs. Themes that show excerpts can use that break. Readers who open the post see the whole piece.

## Add photos and video

Drag a file onto the editor or use the image button. Add alternative text that describes what matters in the image. For example, in `![A deer beside the gate](/media/deer.jpg)` the text between the square brackets describes the photo. Use the address Sumi inserts for your upload.

The web editor resizes large images before upload. Sumi can generate smaller versions when image processing is available. For video, choose a cover image under **More options**. On Cloudflare, [enable R2](../deployment/cloudflare-workers.md) before uploading files.

> **Note:** Keep your original files. Sumi can remove media that no content uses after an edit or deletion. It also checks for abandoned uploads after 24 hours.

## Organise posts

Add topics under **Settings** in **General**, then select them in the editor. A category called Travel has an archive at `/categories/travel/` and feeds at `/categories/travel/feed.xml` and `/categories/travel/feed.json`.

By default a post titled Morning walk uses a dated address such as `/2026/03/17/morning-walk/`. For an untitled note Sumi tries the first six words after removing formatting. It uses a timestamp if it cannot make a slug from the text.

Change the slug under **More options** before publishing. To use addresses such as `/morning-walk/`, find **Post URLs** in **Settings**. Changing a published address can break links people have saved.

## Save or schedule

Choose **Save draft** to keep working privately. Return to **Posts** and open **Drafts** to continue.

To publish later, select **Schedule for later**, choose a date and time and click **Schedule**. Check your site's time zone first. Sumi publishes when its next scheduled task runs and queues [cross-posts](../social/syndication.md) at that point.

## Reply to another post

Open **Replies** and choose **Send a reply**. Paste the address of the original post and write your response. Sumi keeps replies out of your main timeline. Delivery depends on the services both sites support, including [Webmentions](../social/webmentions.md).

## Read a post as Markdown

Open `/index.md` for recent posts or use a Markdown address such as `/about.md` for a published page. Clients can also request `Accept: text/markdown` on a post or page. Keep a [portable export](../extras/backups.md) if you want drafts and media as well.
