# Themes and appearance

Sumi renders your site with LiquidJS templates and ships with eight built-in themes. You can customise colours and links from the admin UI or install your own LiquidJS theme.

In this guide you will learn:

- how to switch built-in themes, accent colours and navigation links
- how Sumi Drive speeds up page transitions
- how to build and upload a custom LiquidJS theme

## Built-in themes

Open **Appearance** in `/admin` to switch between the eight built-in themes:

- **Editorial** is a warm, serif-forward journal layout with generous typography.
- **Minimal** is a crisp, compact layout using system sans-serif typography.
- **Broadsheet** pairs a centred print masthead and featured lead story with a two-column newspaper grid.
- **Folio** is a wide exhibition gallery with framed photo plates and quiet placard captions.
- **Notebook** pairs a sticky left garden sidebar with a margin-dated commonplace ledger.
- **Terminal** is a structured monospace field log with architectural rules and ISO timestamps.
- **Nocturne** is a dark-first midnight salon with warm brass hairlines and framed cards.
- **Zine** brings small-press Swiss risograph character with bold ink borders and offset cards.

Pick one of the six curated accent swatches or choose any custom colour with the colour picker. Changes preview immediately on the theme cards.

## Menu and profile links

Use **Menu links** to control the top navigation bar. If you leave it empty, Sumi links your published static pages automatically.

Use **Profile links** to list your profiles on other sites (such as GitHub, Mastodon or personal links). Sumi adds `rel="me"` automatically so Mastodon and IndieAuth services can verify your domain.

## Sumi Drive

Sumi includes a lightweight client-side navigation runtime served at `/_sumi/runtime.js`. When enabled on a theme (and in the admin UI), internal links swap content in place with a delayed progress bar (and optional browser view transitions in custom themes), falling back to standard page loads if JavaScript is unavailable.

## Building a custom theme

A custom theme is a folder of `.liquid` templates, stylesheets and an optional `theme.json` manifest:

```json
{
  "id": "notebook",
  "name": "Notebook",
  "description": "A minimal personal theme.",
  "version": "1.0.0"
}
```

To match the RSS preview to your theme, add `"feedAccentColor": "#23a6d5"` to `theme.json`. Sumi adjusts the colour for readability in light and dark mode. Omit it to use the site accent. Feed readers still receive the full posts.

For longer previews in a post list, use `{% assign preview = post | post_excerpt: 70 %}`. Render `{{ preview.excerptHtml }}` and show a link to the full post when `preview.hasMore` is true. Sumi finishes the block containing the 70th word unless the opening block is unusually long. A manual `<!-- more -->` marker takes priority.

Any template you omit falls back to **Editorial**, so you only need to include the files you want to override. Supported template filenames are:

| File | Purpose |
| --- | --- |
| `layout.liquid` | Outer HTML shell (receives `content_for_layout`, `site`, `meta`) |
| `home.liquid` | Homepage post list and pagination |
| `post.liquid` | Single article or note (with replies and webmentions) |
| `page.liquid` | Static page |
| `category.liquid` | Category archive page |
| `collection.liquid` | Optional custom layout for Lists |
| `feed.xml.liquid` | Optional custom RSS 2.0 XML template |
| `feed.json.liquid` | Optional custom JSON Feed template |
| `404.liquid` | Not-found page |
| `styles.css` | Theme stylesheet (served at `/_sumi/theme/<id>/v/<hash>/styles.css` with immutable caching) |
| `public/...` | Optional static pages, binary assets and custom `.liquid` pages served at the site root |

> **Note:** Custom themes require media storage to be enabled (Cloudflare R2 on Cloudflare Workers, or local disk on self-hosted instances) so static theme stylesheets, fonts and images are stored outside the database and cached at the edge.

### Static pages and assets in `public/`

Any files placed under `public/` in your custom theme are served from the site root when no post, page or list uses that path:

- **Static HTML pages** such as `public/inkstead/indieauth/index.html` or `public/inkstead/buffer/callback/index.html` are served verbatim at `/inkstead/indieauth/` and `/inkstead/buffer/callback/` without wrapping them in `layout.liquid`.
- **Binary assets** such as `public/favicon.ico`, `public/og-image.png`, `public/fonts/display.woff2` or `public/assets/icon.png` (up to 1 MiB per file) are stored with the theme and served with the matching `Content-Type`.
- **Custom Liquid pages** such as `public/inkstead/index.liquid` render with full access to `site`, `posts`, `pages` and `categories`. Documents starting with `<!doctype html>` or `<html>` render standalone; fragments are wrapped in `layout.liquid`.

To install a theme from your computer, expand **Install a custom theme** under **Appearance** in `/admin`, pick your theme folder and click **Upload theme**. You can also push themes programmatically via `PUT /api/v1/themes/:id` with an admin bearer token.

## Developing a theme locally with the CLI

You do not need to set up a full Sumi server to design or test a theme. The `sumi` binary includes local theme tooling with realistic sample posts, photos, comments, pages and lists:

```bash
sumi theme init ./my-theme --from editorial
sumi theme dev ./my-theme --open
sumi theme check ./my-theme
```

`sumi theme dev` starts a temporary preview server, watches your folder for edits and reloads the browser automatically on save. When you are ready to publish to your hosted site, sign in once and push it directly:

```bash
sumi login https://yourdomain.com
sumi theme push ./my-theme --activate
```

### Using the CLI MCP server with coding agents

If you build themes with a coding agent (such as Claude Code, Cursor, Codex or Antigravity), configure `sumi mcp` as a local MCP server. It bundles Sumi's documentation offline (`docs_search`, `docs_read`) alongside `theme_init`, `theme_check` and `theme_push`, so the agent can look up template variables and verify every route before pushing changes. Run `sumi mcp --print-config` to print the JSON snippet for your editor.

## Installing a theme from GitHub

You can install a theme directly from a GitHub repository under **Appearance -> Install a custom theme**:

- **Public repositories** work without signing in to GitHub: enter `owner/repo` (and an optional branch or subfolder) and click **Install from GitHub**.
- **Private repositories** reuse your site's GitHub connection. Connect with a fine-grained personal access token (`Contents: Read-only`) in the web admin or sign in with one tap in the Inkstead app, then pick a repository from the list.
- Turn on **Auto-update when the repository changes** to check the branch automatically and pull new commits without re-uploading files, or click **Sync** on the theme card at any time.
