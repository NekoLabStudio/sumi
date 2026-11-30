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
