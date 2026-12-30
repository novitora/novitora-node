#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
# MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
# Usage: scripts/stage-npm.sh <tarball>
# Run by the last job of .github/workflows/release.yml. Puts one packed tarball into npm's waiting room, with its proof of
# origin. Nobody can install it from there: npm asks for our yes first, and gives it out as `next`, not as `latest`.
# Says `waits=yes` in the job's outputs when this very file waits now. While a version waits, or when it is out, npm takes
# no other file under its number, and this run has nothing to do.
set -euo pipefail
tarball="${1:?usage: stage-npm.sh <tarball>}"
[[ -f "$tarball" ]] || { echo "stage-npm: $tarball not found" >&2; exit 1; }
tarball="$(realpath "$tarball")"
field() { tar -xOzf "$tarball" package/package.json | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8"))[process.argv[1]]' "$1"; }
name=$(field name) version=$(field version)
answer() { echo "stage-npm: $2"; echo "waits=$1" >> "${GITHUB_OUTPUT:-/dev/null}"; }
mine="sha512-$(openssl dgst -sha512 -binary "$tarball" | base64 -w0)"
published=$(npm view "$name@$version" dist.integrity 2>/dev/null || true)
if [[ "$published" == "$mine" ]]; then
  answer no "$name@$version is out already, from this file"
  exit 0
elif [[ -n "$published" ]]; then
  echo "stage-npm: $name@$version is out already, from another file ($published)" >&2
  exit 1
fi
# A run that broke off and is started again after a newer version went out: this one must not wait for our yes any more.
latest=$(npm view "$name" dist-tags.latest)
if [[ "$(printf '%s\n' "$latest" "$version" | sort -V | tail -n 1)" != "$version" ]]; then
  echo "stage-npm: $latest is out already and holds these changes, so $version does not go out any more" >&2
  exit 1
fi
# npm takes this package from its own repository only. Anywhere else, such as a fork, everything up to the upload runs.
home=$(node -p 'JSON.parse(require("fs").readFileSync("scripts/release/about.json", "utf8")).repository')
if [[ "${GITHUB_REPOSITORY:-}" != "$home" ]]; then
  npm publish "$tarball" --dry-run --access public --tag next
  answer no "$name@$version is ready. Not uploaded, because this is ${GITHUB_REPOSITORY:-no workflow} and not $home"
  exit 0
fi
if npm stage publish "$tarball" --provenance --access public --tag next 2>&1 | tee /tmp/said; then
  answer yes "$name@$version waits for our yes"
elif grep -qiE 'E409|EPUBLISHCONFLICT|previously (published|staged)|already (exists|staged|been staged)' /tmp/said; then
  answer no "another build of $name@$version waits already. When that is out, start this workflow by hand for what came after it"
else
  exit 1
fi
