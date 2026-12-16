#!/usr/bin/env bash
#
# prepare-release.sh <version>
#
# Performs every file edit a release needs in one deterministic pass:
#   - src/env.ts -> SUMI_VERSION = "<version>"
#   - package.json & package-lock.json -> "version": "<version>"
#   - For stable releases (MAJOR.MINOR.PATCH): rolls docs/upgrading/next.md ->
#     docs/upgrading/<version>.md, resets next.md and updates docs/upgrading/index.md.
#   - Regenerates src/cli/embedded-docs.ts so offline CLI docs stay in sync.
#
# Deliberately performs no git operations: .github/workflows/prepare-release.yml
# commits, tags and pushes around this script, and running it locally leaves
# you in control of git.
set -euo pipefail
cd "$(dirname "$0")/.."

VERSION="${1:-}"

pattern='^([3-9]|[1-9][0-9]+)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$'
if [[ ! "$VERSION" =~ $pattern || ${#VERSION} -gt 128 ]]; then
  echo "usage: support/prepare-release.sh <MAJOR.MINOR.PATCH[-prerelease]>" >&2
  exit 1
fi

if [ "${2:-}" = "--check-version" ]; then
  exit 0
fi

ENV_FILE="src/env.ts"
CURRENT="$(sed -n 's/.*SUMI_VERSION = "\([^"]*\)".*/\1/p' "$ENV_FILE")"
if [ "$CURRENT" = "$VERSION" ]; then
  echo "SUMI_VERSION is already $VERSION; nothing to do." >&2
  exit 1
fi

# 1. Update src/env.ts, package.json and package-lock.json deterministically.
node -e '
const fs = require("node:fs");
const version = process.argv[1];

const envPath = "src/env.ts";
const envSrc = fs.readFileSync(envPath, "utf8");
const nextEnv = envSrc.replace(/export const SUMI_VERSION = "[^"]*";/, `export const SUMI_VERSION = "${version}";`);
if (nextEnv === envSrc || !nextEnv.includes(`SUMI_VERSION = "${version}"`)) {
  console.error("Failed to update SUMI_VERSION in src/env.ts");
  process.exit(1);
}
fs.writeFileSync(envPath, nextEnv);

const pkgPath = "package.json";
const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
pkg.version = version;
fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n");

const lockPath = "package-lock.json";
if (fs.existsSync(lockPath)) {
  const lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
  lock.version = version;
  if (lock.packages && lock.packages[""]) {
    lock.packages[""].version = version;
  }
  fs.writeFileSync(lockPath, JSON.stringify(lock, null, 2) + "\n");
}
' "$VERSION"

# 2. For stable releases, roll docs/upgrading/next.md -> docs/upgrading/<version>.md.
if ! printf '%s' "$VERSION" | grep -q '-'; then
  NEXT="docs/upgrading/next.md"
  PAGE="docs/upgrading/$VERSION.md"
  if [ ! -f "$NEXT" ]; then
    echo "$NEXT is missing" >&2
    exit 1
  fi
  if [ -f "$PAGE" ]; then
    echo "$PAGE already exists" >&2
    exit 1
  fi

  BODY="$(sed -e '1d' -e '/<!-- unreleased-intro-start/,/<!-- unreleased-intro-end -->/d' "$NEXT" \
          | grep -v '^$' || true)"
  if [ "$BODY" = "Nothing yet." ] || [ -z "$BODY" ]; then
    cat > "$PAGE" <<ALLCLEAR
# Sumi $VERSION

Nothing needs changing on your site: update Sumi and any database migrations run automatically.
ALLCLEAR
  else
    sed -e "1s/^# .*/# Sumi $VERSION/" \
        -e '/<!-- unreleased-intro-start/,/<!-- unreleased-intro-end -->/d' \
        "$NEXT" > "$PAGE"
  fi
  grep -q "^# Sumi $VERSION$" "$PAGE"

  cat > "$NEXT" <<'TEMPLATE'
# Unreleased

<!-- unreleased-intro-start (support/prepare-release.sh drops this block at release) -->
The notes for the next release: everything below is in `main` and ships
together when the version is tagged.
<!-- unreleased-intro-end -->

Nothing yet.
TEMPLATE

  node -e '
  const fs = require("node:fs");
  const version = process.argv[1];
  const indexPath = "docs/upgrading/index.md";
  const src = fs.readFileSync(indexPath, "utf8");
  const entry = `- [Sumi ${version}](/upgrading/${version}/)`;
  if (src.includes(entry)) process.exit(0);
  const marker = "<!-- newest-first -->";
  const next = src.includes(marker)
    ? src.replace(marker, `${marker}\n${entry}`)
    : src.replace("## Versions\n\n", `## Versions\n\n${marker}\n${entry}\n`);
  if (next === src) {
    console.error("Failed to update docs/upgrading/index.md");
    process.exit(1);
  }
  fs.writeFileSync(indexPath, next);
  ' "$VERSION"
fi

# 3. Regenerate offline embedded CLI docs if the script exists.
if [ -f "scripts/generate-embedded-docs.mjs" ]; then
  node scripts/generate-embedded-docs.mjs
fi

echo "Prepared release $VERSION (was $CURRENT):"
echo "  src/env.ts"
echo "  package.json"
echo "  package-lock.json"
if ! printf '%s' "$VERSION" | grep -q '-'; then
  echo "  docs/upgrading/$VERSION.md (from next.md, fresh next.md started)"
  echo "  docs/upgrading/index.md"
fi
