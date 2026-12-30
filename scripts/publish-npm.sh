#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
# MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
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
# A run that broke off and is started again after a newer version went out: this one would become what npm installs.
latest=$(npm view "$name" dist-tags.latest)
if [[ "$(printf '%s\n' "$latest" "$version" | sort -V | tail -n 1)" != "$version" ]]; then
  echo "publish-npm: $latest is out already and holds these changes, so $version does not go out any more" >&2
  exit 1
fi
# npm takes this package from its own repository only. Anywhere else, such as a fork, everything up to the upload runs.
home=$(node -p 'JSON.parse(require("fs").readFileSync("scripts/release/about.json", "utf8")).repository')
if [[ "${GITHUB_REPOSITORY:-}" != "$home" ]]; then
  npm publish "$tarball" --dry-run --access public
  echo "publish-npm: $name@$version is ready. Not uploaded, because this is ${GITHUB_REPOSITORY:-no workflow} and not $home"
  exit 0
fi
if [[ "${NPM_STAGE:-}" == "1" ]]; then
  staged_shasum=$(npm stage list "$name" --json 2>/dev/null | node -e '
    const [pkg, ver] = process.argv.slice(1);
    let data = "";
    process.stdin.on("data", (c) => { data += c; });
    process.stdin.on("end", () => {
      try {
        const items = JSON.parse(data);
        const hit = Array.isArray(items) && items.find((i) => i.packageName === pkg && i.version === ver);
        if (hit) process.stdout.write(hit.shasum || "staged");
      } catch {}
    });
  ' "$name" "$version" || true)
  if [[ -n "$staged_shasum" ]]; then
    local_shasum=$(sha1sum "$tarball" | cut -d' ' -f1)
    if [[ "$staged_shasum" == "$local_shasum" ]]; then
      echo "publish-npm: $name@$version is already staged from this tarball"
      exit 0
    fi
    echo "publish-npm: $name@$version is already staged with different contents ($staged_shasum)" >&2
    exit 1
  fi
  npm stage publish "$tarball" --provenance --access public
  echo "publish-npm: staged $name@$version"
else
  npm publish "$tarball" --provenance --access public
  echo "publish-npm: published $name@$version"
fi
