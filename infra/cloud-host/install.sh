#!/bin/sh
# Installs the `aftermath` command for running Aftermath on your own server (Linux or macOS):
#
#   curl -fsSL https://raw.githubusercontent.com/vfurkanguner/aftermath/main/infra/cloud-host/install.sh | sh
#
# It reads the release channel's manifest (<release url>/server-<channel>/latest.json), downloads
# this platform's tarball, checks its SHA-256, unpacks it into <install root>/versions/<version>,
# points <install root>/current at it and writes a small `aftermath` wrapper on PATH. Nothing runs
# as root and nothing is started: the next step is `aftermath service install`.
#
#   AFTERMATH_CHANNEL       stable (default) or another channel
#   AFTERMATH_RELEASE_URL   where the releases are (default: the GitHub releases)
#   AFTERMATH_INSTALL_ROOT  default ~/.local/share/aftermath-cli
#   AFTERMATH_BIN_DIR       default ~/.local/bin
#
# Needs Node 22 or later, curl, tar and sha256sum (or shasum).
set -eu

CHANNEL="${AFTERMATH_CHANNEL:-stable}"
RELEASE_URL="${AFTERMATH_RELEASE_URL:-https://github.com/vfurkanguner/aftermath/releases/download}"
ROOT="${AFTERMATH_INSTALL_ROOT:-$HOME/.local/share/aftermath-cli}"
BIN_DIR="${AFTERMATH_BIN_DIR:-$HOME/.local/bin}"

fail() { echo "aftermath install: $*" >&2; exit 1; }

case "$CHANNEL" in *[!a-z0-9-]*|"") fail "the channel must be a name like stable or beta" ;; esac

command -v node >/dev/null 2>&1 || fail "Node 22 or later is needed (https://nodejs.org)"
NODE="$(command -v node)"
"$NODE" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' || fail "Node 22 or later is needed (this is $("$NODE" --version))"
command -v curl >/dev/null 2>&1 || fail "curl is needed"
command -v tar >/dev/null 2>&1 || fail "tar is needed"
if command -v sha256sum >/dev/null 2>&1; then SHA="sha256sum"; elif command -v shasum >/dev/null 2>&1; then SHA="shasum -a 256"; else fail "sha256sum or shasum is needed"; fi

case "$(uname -s)" in Linux) OS=linux ;; Darwin) OS=darwin ;; *) fail "only Linux and macOS are supported" ;; esac
case "$(uname -m)" in x86_64|amd64) ARCH=x64 ;; aarch64|arm64) ARCH=arm64 ;; *) fail "unsupported CPU $(uname -m)" ;; esac

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT INT TERM

MANIFEST_URL="${RELEASE_URL%/}/server-$CHANNEL/latest.json"
echo "aftermath: reading $MANIFEST_URL"
curl -fsSL "$MANIFEST_URL" -o "$TMP/latest.json" || fail "could not read the $CHANNEL release manifest"

# version, tarball URL and SHA-256 for this platform, one per line (checked before use).
"$NODE" -e '
  const m = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  const a = m.assets && m.assets[process.argv[2]];
  if (typeof m.version !== "string" || !/^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/.test(m.version)) process.exit(2);
  if (!a || typeof a.url !== "string" || !/^[0-9a-f]{64}$/.test(a.sha256)) process.exit(3);
  const url = /^[a-z]+:\/\//.test(a.url) ? a.url : new URL(a.url, process.argv[3]).toString();
  process.stdout.write([m.version, url, a.sha256].join("\n") + "\n");
' "$TMP/latest.json" "$OS-$ARCH" "$MANIFEST_URL" > "$TMP/asset" \
  || fail "no $CHANNEL release for $OS-$ARCH yet (a darwin release is packed on a Mac: package-release.sh); on macOS you can run the Docker route instead"
VERSION="$(sed -n 1p "$TMP/asset")"
TARBALL_URL="$(sed -n 2p "$TMP/asset")"
SHA256="$(sed -n 3p "$TMP/asset")"

echo "aftermath: downloading $VERSION ($OS-$ARCH)"
curl -fsSL "$TARBALL_URL" -o "$TMP/aftermath.tar.gz" || fail "the download failed"
GOT="$($SHA "$TMP/aftermath.tar.gz" | cut -d' ' -f1)"
[ "$GOT" = "$SHA256" ] || fail "the download's SHA-256 does not match the manifest"

umask 022
mkdir -p "$ROOT/versions" "$BIN_DIR"
rm -rf "$ROOT/versions/$VERSION.partial"
mkdir -p "$ROOT/versions/$VERSION.partial"
tar -xzf "$TMP/aftermath.tar.gz" -C "$ROOT/versions/$VERSION.partial"
[ -f "$ROOT/versions/$VERSION.partial/dist/cli.js" ] || fail "the release holds no dist/cli.js"
rm -rf "$ROOT/versions/$VERSION"
mv "$ROOT/versions/$VERSION.partial" "$ROOT/versions/$VERSION"
ln -sfn "versions/$VERSION" "$ROOT/.current.next"
# rename(2) replaces the `current` link itself; `mv` would follow it and move the new link INTO the
# old version's directory when `current` already exists.
"$NODE" -e 'require("fs").renameSync(process.argv[1], process.argv[2])' "$ROOT/.current.next" "$ROOT/current" \
  || fail "could not point $ROOT/current at $VERSION"

# The wrapper: the CLI with this Node, and where it is installed (for `aftermath update`).
cat > "$TMP/aftermath" <<EOF
#!/bin/sh
AFTERMATH_INSTALL_ROOT='$ROOT'
export AFTERMATH_INSTALL_ROOT
exec '$NODE' '$ROOT/current/dist/cli.js' "\$@"
EOF
chmod 755 "$TMP/aftermath"
mv "$TMP/aftermath" "$BIN_DIR/aftermath"

echo "aftermath $VERSION installed: $BIN_DIR/aftermath"
case ":$PATH:" in *":$BIN_DIR:"*) ;; *) echo "add it to your PATH:  export PATH=\"$BIN_DIR:\$PATH\"" ;; esac
echo
echo "next: aftermath service install    (add --direct-port 8443 --public your.host to reach it from your Macs)"
echo "then: aftermath pair               (the pair link for Machines → Add a machine → Own server)"
