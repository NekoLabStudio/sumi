# Unreleased

<!-- unreleased-intro-start (support/prepare-release.sh drops this block at release) -->
The notes for the next release: everything below is in `main` and ships
together when the version is tagged.
<!-- unreleased-intro-end -->

## Filters everywhere in templates

Filters (`|`) now work in any template expression, including `@for` loops (`@for post in posts | slice(0, 5)`), `@if` and `@if let` conditions, comparisons, ternary branches and component arguments. Parenthesised output expressions such as `{(flag ? "yes" : "no") | upcase}` are now parsed as well.

Filters bind tighter than ternaries and operators. If a template previously relied on `{flag ? a : b | upcase}` applying `upcase` to both branches, wrap the ternary in parentheses: `{(flag ? a : b) | upcase}`.
