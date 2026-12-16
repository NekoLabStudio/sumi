#!/bin/sh
set -eu

REPOSITORY="${SUMI_REPOSITORY:-NekoLabStudio/sumi}"
INSTALL_DIR="${SUMI_INSTALL_DIR:-/usr/local/bin}"
VERSION="${SUMI_VERSION:-latest}"
BIN_NAME="sumi"

usage() {
  cat <<'EOF'
Sumi installer

Usage:
  curl -fsSL https://oss.nekolab.studio/sumi/install.sh | sh
  curl -fsSL https://oss.nekolab.studio/sumi/install.sh | sh -s -- --dir "$HOME/.local/bin"

Options:
  --dir DIR          Install directory. Defaults to /usr/local/bin.
  --version VERSION  Install a specific Sumi release (for example 3.0.0).
  --repository REPO  GitHub repository. Defaults to NekoLabStudio/sumi.
  --help             Show this help.
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dir)
      shift
      if [ "$#" -eq 0 ]; then
        echo "--dir requires a value." >&2
        exit 1
      fi
      INSTALL_DIR="$1"
      ;;
    --version)
      shift
      if [ "$#" -eq 0 ]; then
        echo "--version requires a value." >&2
        exit 1
      fi
      VERSION="${1#v}"
      ;;
    --repository)
      shift
      if [ "$#" -eq 0 ]; then
        echo "--repository requires a value." >&2
        exit 1
      fi
      REPOSITORY="$1"
      ;;
    --help|-h|help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
  shift
done

fetch_to_file() {
  URL="$1"
  OUTPUT="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "$URL" -o "$OUTPUT"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$OUTPUT" "$URL"
  else
    echo "curl or wget is required to install Sumi." >&2
    exit 1
  fi
}

fetch_stdout() {
  URL="$1"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "$URL"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO - "$URL"
  else
    echo "curl or wget is required to install Sumi." >&2
    exit 1
  fi
}

detect_asset() {
  OS="$(uname -s)"
  ARCH="$(uname -m)"
  case "$OS" in
    Darwin)
      case "$ARCH" in
        arm64|aarch64) printf '%s\n' "sumi-darwin-arm64" ;;
        *)
          echo "Unsupported macOS architecture: $ARCH (Apple Silicon arm64 is supported)." >&2
          exit 1
          ;;
      esac
      ;;
    Linux)
      case "$ARCH" in
        x86_64|amd64) printf '%s\n' "sumi-linux-x64" ;;
        arm64|aarch64) printf '%s\n' "sumi-linux-arm64" ;;
        *)
          echo "Unsupported Linux architecture: $ARCH (x86_64 and arm64 are supported)." >&2
          exit 1
          ;;
      esac
      ;;
    *)
      echo "Unsupported operating system: $OS (macOS and Linux are supported)." >&2
      exit 1
      ;;
  esac
}

latest_version() {
  if [ "$REPOSITORY" = "NekoLabStudio/sumi" ]; then
    MANIFEST="$(fetch_stdout "https://oss.nekolab.studio/sumi/latest.json" 2>/dev/null || true)"
    TAG="$(printf '%s\n' "$MANIFEST" | sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)"
    TAG="${TAG#v}"
    if [ -n "$TAG" ]; then
      printf '%s\n' "$TAG"
      return 0
    fi
  fi
  JSON="$(fetch_stdout "https://api.github.com/repos/$REPOSITORY/releases/latest")"
  TAG="$(printf '%s\n' "$JSON" | sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)"
  TAG="${TAG#v}"
  if [ -z "$TAG" ]; then
    echo "Could not determine latest Sumi release." >&2
    exit 1
  fi
  printf '%s\n' "$TAG"
}

checksum_for_asset() {
  REL_VER="$1"
  ASSET_NAME="$2"
  SUMS_URL="https://github.com/$REPOSITORY/releases/download/v$REL_VER/SHA256SUMS.txt"
  CHECKSUM="$(fetch_stdout "$SUMS_URL" | awk -v asset="$ASSET_NAME" '{ f=$2; sub(/^\*/, "", f); if (f == asset) { print $1; exit } }')"
  if [ -z "$CHECKSUM" ]; then
    echo "Could not find checksum for $ASSET_NAME in Sumi $REL_VER." >&2
    exit 1
  fi
  printf '%s\n' "$CHECKSUM"
}

verify_checksum() {
  FILE="$1"
  EXPECTED="$2"
  if command -v shasum >/dev/null 2>&1; then
    ACTUAL="$(shasum -a 256 "$FILE" | awk '{ print $1 }')"
  elif command -v sha256sum >/dev/null 2>&1; then
    ACTUAL="$(sha256sum "$FILE" | awk '{ print $1 }')"
  else
    echo "shasum or sha256sum is required to verify Sumi downloads." >&2
    exit 1
  fi

  if [ "$ACTUAL" != "$EXPECTED" ]; then
    echo "Checksum verification failed for $FILE." >&2
    echo "Expected $EXPECTED but got $ACTUAL." >&2
    exit 1
  fi
}

install_file() {
  SOURCE="$1"
  TARGET="$2"
  TARGET_DIR="$(dirname -- "$TARGET")"

  if mkdir -p "$TARGET_DIR" 2>/dev/null && [ -w "$TARGET_DIR" ]; then
    if command -v install >/dev/null 2>&1; then
      install -m 755 "$SOURCE" "$TARGET"
    else
      cp "$SOURCE" "$TARGET"
      chmod 755 "$TARGET"
    fi
    return 0
  fi

  if command -v sudo >/dev/null 2>&1; then
    sudo mkdir -p "$TARGET_DIR"
    if command -v install >/dev/null 2>&1; then
      sudo install -m 755 "$SOURCE" "$TARGET"
    else
      sudo cp "$SOURCE" "$TARGET"
      sudo chmod 755 "$TARGET"
    fi
    return 0
  fi

  echo "Cannot write to $TARGET_DIR." >&2
  echo "Run again with --dir pointing at a writable directory, or install with sudo." >&2
  exit 1
}

ASSET="$(detect_asset)"
if [ "$VERSION" = "latest" ]; then
  VERSION="$(latest_version)"
fi

# Validate repository and version strictly before constructing release URLs
case "$REPOSITORY" in
  *[!A-Za-z0-9_./-]*|*..*|""|/*|*/)
    echo "Invalid repository: $REPOSITORY" >&2
    exit 1
    ;;
esac
if ! printf '%s\n' "$VERSION" | grep -Eq '^([3-9]|[1-9][0-9]+)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$'; then
  echo "Invalid Sumi version: $VERSION" >&2
  exit 1
fi

TMPDIR_ROOT="${TMPDIR:-/tmp}"
TMPDIR_PATH="$(mktemp -d "$TMPDIR_ROOT/sumi-install.XXXXXX")"
cleanup() {
  rm -rf "$TMPDIR_PATH"
}
trap cleanup 0 1 2 15

DOWNLOAD_PATH="$TMPDIR_PATH/$BIN_NAME"
SUMS_PATH="$TMPDIR_PATH/SHA256SUMS.txt"
SIG_B64_PATH="$TMPDIR_PATH/SHA256SUMS.txt.sig"
SIG_BIN_PATH="$TMPDIR_PATH/SHA256SUMS.txt.sig.bin"
PUBKEY_PATH="$TMPDIR_PATH/sumi-release.pub.pem"

BASE_URL="https://github.com/$REPOSITORY/releases/download/v$VERSION"
ASSET_URL="$BASE_URL/$ASSET"

echo "Downloading Sumi $VERSION ($ASSET)..." >&2
fetch_to_file "$ASSET_URL" "$DOWNLOAD_PATH"
fetch_to_file "$BASE_URL/SHA256SUMS.txt" "$SUMS_PATH"

SIGNATURE_VERIFIED=0
if [ "$REPOSITORY" = "NekoLabStudio/sumi" ] && command -v openssl >/dev/null 2>&1; then
  if openssl pkeyutl -help 2>&1 | grep -q -- "-rawin"; then
    fetch_to_file "$BASE_URL/SHA256SUMS.txt.sig" "$SIG_B64_PATH"
    openssl base64 -d -A -in "$SIG_B64_PATH" -out "$SIG_BIN_PATH" 2>/dev/null || openssl base64 -d -in "$SIG_B64_PATH" -out "$SIG_BIN_PATH"
    cat >"$PUBKEY_PATH" <<'EOF'
-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEA88zJ50LjKTbcqV5WkIkJuo59TWlkNL4d4LbNVxApNxE=
-----END PUBLIC KEY-----
EOF
    if ! openssl pkeyutl -verify -pubin -inkey "$PUBKEY_PATH" -rawin -in "$SUMS_PATH" -sigfile "$SIG_BIN_PATH" >/dev/null 2>&1; then
      echo "Release signature verification failed for Sumi $VERSION." >&2
      exit 1
    fi
    SIGNATURE_VERIFIED=1
  fi
fi
if [ "$REPOSITORY" = "NekoLabStudio/sumi" ] && [ "$SIGNATURE_VERIFIED" -ne 1 ]; then
  echo "Note: this system's openssl cannot check Ed25519 signatures, so only the download checksum was verified." >&2
fi

CHECKSUM="$(awk -v asset="$ASSET" '{ f=$2; sub(/^\*/, "", f); if (f == asset) { print $1; exit } }' "$SUMS_PATH")"
if [ -z "$CHECKSUM" ]; then
  echo "Could not find checksum for $ASSET in Sumi $VERSION." >&2
  exit 1
fi
verify_checksum "$DOWNLOAD_PATH" "$CHECKSUM"
chmod +x "$DOWNLOAD_PATH"

install_file "$DOWNLOAD_PATH" "$INSTALL_DIR/$BIN_NAME"

cat <<EOF
Installed Sumi $VERSION to $INSTALL_DIR/$BIN_NAME.

Start a self-hosted site:
  sumi serve --data-dir ./data --site-url https://example.com

Or deploy to Cloudflare Workers:
  sumi deploy
EOF
