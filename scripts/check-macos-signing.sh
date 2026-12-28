#!/bin/sh
# Builds two agent versions with throwaway keys and checks that macOS would see
# one program: the same designated requirement, bound to the certificate and not
# to the build. Leaves both releases in the given directory.
#   scripts/check-macos-signing.sh OUTPUT_DIR   (needs node, go, openssl, rcodesign)
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
mkdir -p "$1"
out=$(cd "$1" && pwd)
keys=$(mktemp -d)
trap 'rm -rf "$keys"' EXIT
openssl genpkey -algorithm ed25519 -out "$keys/release.pem"
openssl req -x509 -newkey rsa:2048 -nodes -keyout "$keys/mac.key" -out "$keys/mac.crt" -days 2 -subj '/CN=Hostherd CI' \
  -addext basicConstraints=critical,CA:false -addext keyUsage=critical,digitalSignature -addext extendedKeyUsage=critical,codeSigning 2>/dev/null
cat "$keys/mac.key" "$keys/mac.crt" > "$keys/mac.pem"

if SIGNING_KEY_FILE="$keys/release.pem" RELEASE_DIR="$keys/none" node "$root/scripts/build-release.mjs" 2>/dev/null; then
  echo 'A build without the macOS certificate must stop' >&2; exit 1
fi
for version in 9.0.1 9.0.2; do
  SIGNING_KEY_FILE="$keys/release.pem" MACOS_SIGNING_FILE="$keys/mac.pem" RELEASE_VERSION=$version RELEASE_DIR="$out/$version" node "$root/scripts/build-release.mjs"
done
certificate=$(openssl x509 -in "$keys/mac.crt" -outform DER | openssl dgst -sha1 | sed 's/.* //')
for arch in amd64 arm64; do
  for version in 9.0.1 9.0.2; do
    "${RCODESIGN:-rcodesign}" print-signature-info "$out/$version/hostherd-darwin-$arch" > "$keys/info"
    requirement=$(sed -n "s/^.*'designated(3): 0: \(.*\);'$/\1/p" "$keys/info")
    echo "$arch $version $requirement"
    [ "$requirement" = "(identifier \"io.hostherd.app\") and (certificate root = H\"$certificate\")" ] || { echo 'Unexpected designated requirement' >&2; exit 1; }
    grep -q 'signature_verifies: true' "$keys/info" || { echo 'The signature does not verify' >&2; exit 1; }
  done
  if cmp -s "$out/9.0.1/hostherd-darwin-$arch" "$out/9.0.2/hostherd-darwin-$arch"; then echo 'The two versions are the same file' >&2; exit 1; fi
done
