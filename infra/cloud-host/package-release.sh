#!/bin/sh
# Builds the own-server release that install.sh and `aftermath update` read: the server bundle
# (dist/, with dist/cli.js), its production node_modules and a VERSION file, as one tarball per
# platform, plus the channel's latest.json manifest.
#
#   sh infra/cloud-host/package-release.sh 1.4.0 [stable] [out dir]     # from the repository root
#
# Linux x64/arm64 come from the Docker build stage (node-pty built for Linux). Run on a Mac, it
# also packs darwin-<this Mac's arch> natively (node-pty ships darwin prebuilds; the Claude Code CLI
# is the owner's own install there). PLATFORMS="linux darwin" (default: linux, plus darwin on a Mac)
# picks them. Upload the out dir's `server-<channel>/` files to <release url>/server-<channel>/ (a
# GitHub release tagged server-<channel>, for the default URL).
set -eu

VERSION="${1:?usage: package-release.sh VERSION [CHANNEL] [OUT]}"
CHANNEL="${2:-stable}"
OUT="${3:-release-out}"
case "$VERSION" in *[!0-9A-Za-z.+-]*|"") echo "bad version" >&2; exit 1 ;; esac

mkdir -p "$OUT/server-$CHANNEL"
DIR="$(cd "$OUT/server-$CHANNEL" && pwd)"
ASSETS=""

pack_linux() {
  arch="$1" platform="$2"
  tag="aftermath-release-build-$arch"
  docker build --platform "$platform" -f infra/cloud-host/Dockerfile --target build -t "$tag" .
  id="$(docker create --platform "$platform" "$tag")"
  stage="$(mktemp -d)"
  docker cp "$id:/out/." "$stage/"
  docker rm "$id" >/dev/null
  printf '%s\n' "$VERSION" > "$stage/VERSION"
  file="aftermath-server-linux-$arch.tar.gz"
  tar -czf "$DIR/$file" -C "$stage" .
  rm -rf "$stage"
  sha="$( (sha256sum "$DIR/$file" 2>/dev/null || shasum -a 256 "$DIR/$file") | cut -d' ' -f1)"
  ASSETS="$ASSETS\"linux-$arch\":{\"url\":\"$file\",\"sha256\":\"$sha\"},"
}

sha_of() { (sha256sum "$1" 2>/dev/null || shasum -a 256 "$1") | cut -d' ' -f1; }

# The same steps as the Dockerfile's build stage, on this Mac.
pack_darwin() {
  case "$(uname -m)" in arm64) arch=arm64 ;; x86_64) arch=x64 ;; *) echo "unsupported Mac CPU" >&2; exit 1 ;; esac
  pnpm install --frozen-lockfile
  pnpm --filter @aftermath/server build
  stage="$(mktemp -d)"
  rmdir "$stage"
  pnpm --filter @aftermath/server deploy --prod --legacy "$stage"
  rm -rf "$stage/src" "$stage/dist"
  cp -R packages/server/dist "$stage/dist"
  printf '%s\n' "$VERSION" > "$stage/VERSION"
  file="aftermath-server-darwin-$arch.tar.gz"
  tar -czf "$DIR/$file" -C "$stage" .
  rm -rf "$stage"
  ASSETS="$ASSETS\"darwin-$arch\":{\"url\":\"$file\",\"sha256\":\"$(sha_of "$DIR/$file")\"},"
}

if [ -z "${PLATFORMS:-}" ]; then
  PLATFORMS="linux"
  [ "$(uname -s)" = Darwin ] && PLATFORMS="linux darwin"
fi
for p in $PLATFORMS; do
  case "$p" in
    linux) pack_linux x64 linux/amd64; pack_linux arm64 linux/arm64 ;;
    darwin) [ "$(uname -s)" = Darwin ] || { echo "darwin assets are packed on a Mac" >&2; exit 1; }; pack_darwin ;;
    *) echo "unknown platform $p" >&2; exit 1 ;;
  esac
done
[ -n "$ASSETS" ] || { echo "no platform packed" >&2; exit 1; }

printf '{"version":"%s","assets":{%s}}\n' "$VERSION" "${ASSETS%,}" > "$DIR/latest.json"
echo "release $VERSION ($CHANNEL) in $DIR"
