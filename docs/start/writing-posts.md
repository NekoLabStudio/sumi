# Writing posts and pages

Sumi stores every post, note, reply and static page as Markdown so your writing stays portable and easy to back up.

In this guide you will learn:

- the difference between articles, notes and static pages
- how to add photos, videos and categories
- how to save drafts and schedule posts for later

## Articles, notes and pages

When you open **Write** in `/admin`, Sumi decides whether a post is an article or a short note based on whether you give it a title.

- **Articles** have a title and appear with a heading and summary on your homepage. On the Fediverse and Bluesky, they share the title and a link back to your site.
- **Notes** leave the title blank. They appear inline on your timeline and federate with their full text and media.
- **Pages** live at clean top-level addresses such as `/about/` or `/now/` and stay out of your blog timeline and RSS feed. Open **Pages** in the sidebar and click **New page** to create one.

## Line breaks

Press Enter once to start a new line and twice to start a new paragraph. This keeps lines in a photo caption or poem together on your site, in feeds and in the full text of shared notes.

## Photos and video

Drag images or video files straight onto the editor, or click the image button in the editor toolbar. Sumi resizes oversized images before upload in the browser and generates optimised variants on the server when image processing is available.

Videos stream natively with HTTP byte-range support so browsers can scrub smoothly. If you attach a video, you can set a custom cover image under **More options** in the sidebar.

> **Note:** Sumi cleans up uploaded files automatically when you remove them from a post, delete a post or abandon an unused upload after 24 hours.

## Categories

If you want to group posts by topic, add your category names once under **Settings** -> **Categories**. Configured categories appear as clickable pills in the editor sidebar so you never have to remember spellings.

Each category gets its own archive page at `/categories/<slug>/` along with dedicated RSS (`/categories/<slug>/feed.xml`) and JSON (`/categories/<slug>/feed.json`) feeds.

## Drafts and scheduling

Use **Save draft** to keep a post private while you work on it. Drafts appear under the **Drafts** tab in **Posts** and are never exposed publicly or in feeds.

To schedule a post for a future time, tick **Schedule for later** in the sidebar, pick a date and time, and click **Schedule**. Sumi wakes up on its alarm or regular cron and publishes the post automatically, triggering any configured federation and cross-posting at publish time.

## Custom web addresses

By default, Sumi generates a clean slug from the title (or timestamp for untitled notes) and places posts at `/year/month/day/slug/` (or `/slug/` if you change **Post URLs** under **Settings** -> **Advanced site settings**). You can override an individual post's slug under **More options** in the editor sidebar.

## Replies

You can reply to any URL on the open web from **Replies** -> **Send a reply** in `/admin`, or directly from Inkstead. Sumi delivers your reply via ActivityPub, Bluesky or Webmention depending on what the target site supports, and keeps replies out of your main blog timeline.

## Markdown counterparts

Sumi automatically serves clean Markdown versions of your published writing alongside the HTML, with `/index.md` for recent posts and a `.md` counterpart for every published post and page (such as `/about.md`). Each HTML page advertises its Markdown URL with `<link rel="alternate" type="text/markdown">` and responds with `text/markdown` directly when a client sends `Accept: text/markdown`. Drafts, scheduled posts, private replies and unlisted lists are never exposed.
