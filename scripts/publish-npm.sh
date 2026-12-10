#!/usr/bin/env bash
# Usage: scripts/publish-npm.sh <tarball>
# Run by the publish job in .github/workflows/release.yml. Publishes one packed tarball with provenance, unless
# that exact version is already on npm (a re-run after a partial failure), in which case it checks the
# published tarball is the same file and stops.
set -euo pipefail
tarball="${1:?usage: publish-npm.sh <tarball>}"
[[ -f "$tarball" ]] || { echo "publish-npm: $tarball not found" >&2; exit 1; }
tarball="$(realpath "$tarball")"
name=$(tar -xOzf "$tarball" package/package.json | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).name')
version=$(tar -xOzf "$tarball" package/package.json | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).version')
local_sha=$(sha512sum "$tarball" | cut -d' ' -f1 | xxd -r -p | base64 -w0)
published=$(npm view "$name@$version" dist.integrity 2>/dev/null || true)
if [[ -n "$published" ]]; then
  if [[ "$published" == "sha512-$local_sha" ]]; then
    echo "publish-npm: $name@$version is already published from this tarball"
    exit 0
  fi
  echo "publish-npm: $name@$version is already on npm with different contents ($published)" >&2
  exit 1
fi
npm publish "$tarball" --provenance --access public
echo "publish-npm: published $name@$version"
