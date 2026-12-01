# Unreleased

<!-- unreleased-intro-start (support/prepare-release.sh drops this block at release) -->
The notes for the next release: everything below is in `main` and ships
together when the version is tagged.
<!-- unreleased-intro-end -->

## Filters everywhere in templates

Filters (`|`) now work in any template expression, including `@for` loops (`@for post in posts | slice(0, 5)`), `@if` and `@if let` conditions, comparisons, ternary branches and component arguments. Parenthesised output expressions such as `{(flag ? "yes" : "no") | upcase}` are now parsed as well.

Filters bind tighter than ternaries and operators. If a template previously relied on `{flag ? a : b | upcase}` applying `upcase` to both branches, wrap the ternary in parentheses: `{(flag ? a : b) | upcase}`.

## Syndication after deploy on GitHub Pages and GitLab Pages

The generated workflows for GitHub Pages and GitLab Pages now deploy the site before running syndication. Previously, both workflows ran `./sumi publish` before Pages finished publishing, which meant providers that fetch live media URLs (such as Buffer) or link previews could hit a 404 for newly published posts.

On GitHub Pages, the workflow now builds and deploys first, runs `./sumi syndicate --commit` after `deploy-pages` completes, and redeploys automatically if syndication recorded new links in post frontmatter. On GitLab Pages, the pipeline now runs a `syndicate` stage after the `pages` job.

Running `./sumi update` (or `./sumi migrate`) refreshes `.github/workflows/publish.yml` and `.gitlab-ci.yml` automatically.

## Video posts and video syndication

Posts now support `videos` (or `video`) and optional `poster` frontmatter, plus `<video>` elements in Markdown. Untitled posts with videos are inferred as `video-note`, rendered with native video players in the default theme, exposed as `collections.videoPosts` and `videoPosts` to themes, and included as enclosures in RSS and attachments in JSON Feed.

Video files (`.mp4`, `.m4v`, `.webm`, `.mov`, `.ogv`) now receive proper video MIME types in `./sumi dev` and Cloudflare Workers deploys, and `./sumi dev` supports HTTP `Range` requests (`206 Partial Content`) for local video playback and scrubbing.

Syndication now uploads videos directly to Mastodon, Pixelfed, Bluesky (via Bluesky's video service with job polling) and Flickr, and sends video URLs through Buffer, including newly supported `buffer:tiktok` and `buffer:youtube` (YouTube Shorts) channels as well as video posts on Instagram and Pinterest.

## Scheduled Sumi update workflows on init

`sumi init` now creates an optional scheduled update workflow alongside the publish workflow for every CI provider: `.github/workflows/update.yml` on GitHub Actions, `.forgejo/workflows/update.yml` on Forgejo Actions and `.gitlab/update.yml` (conditionally included from `.gitlab-ci.yml`) on GitLab CI. Deleting the file opts out permanently; `./sumi migrate` and `./sumi update` never bring it back.

## Syndication manifest, private replies and threaded comments

Builds now emit `dist/syndication.json` listing the latest 30 posts with published Mastodon, Pixelfed or Bluesky syndication entries so external clients can fetch responses without querying the repository.

Git-backed replies placed in `content/replies/*.md` are never published as pages or feeds on the site. Running `./sumi syndicate --replies [--commit]` (or `./sumi syndicate`) dispatches them as Mastodon, Pixelfed or Bluesky replies using your existing credentials and records the published status back in frontmatter. On GitHub Actions, `.github/workflows/publish.yml` ignores `content/replies/**` and a dedicated `.github/workflows/replies.yml` dispatches replies without rebuilding the site; `./sumi update` adds it automatically.

The default theme's `SyndicationLinks` component now progressively loads threaded comments from Mastodon, Pixelfed and Bluesky on post pages, reconstructing nested reply trees and marking replies from the post's author.
