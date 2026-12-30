#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
# MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
# Usage: scripts/release/build.sh fetch
#        scripts/release/build.sh build <version> <output folder>
# Runs inside the image of image.txt; in-container.sh starts it. `fetch` gets the packages that package-lock.json names
# into node_modules/ and runs none of their install scripts. `build` needs no network, only that folder: it sets the version
# and packs the library.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
export NPM_CONFIG_UPDATE_NOTIFIER=false NPM_CONFIG_CACHE=/cache/npm
case "${1:-}" in
fetch) npm ci --ignore-scripts --no-audit --no-fund ;;
build)
  node scripts/set-version.mjs "${2:?version}"
  npm run build
  # Only a trial can be broken on purpose, to see that nothing broken gets out.
  [[ "${BROKEN_ON_PURPOSE:-none}" == none || "$2" == *rc* ]] || { echo "build: $2 is no trial" >&2; exit 1; }
  case "${BROKEN_ON_PURPOSE:-}" in
  "" | none) ;;
  changed-files) echo "// changed on purpose" >> dist/esm/version.js ;;
  cannot-be-imported) for one in dist/{esm,cjs}/version.js; do echo 'throw new Error("broken on purpose");' >> "$one"; done ;;
  *) echo "build: BROKEN_ON_PURPOSE=$BROKEN_ON_PURPOSE?" >&2; exit 1 ;;
  esac
  npm pack --ignore-scripts --pack-destination "${3:?output folder}"
  ;;
*) echo "usage: build.sh fetch | build <version> <output folder>" >&2; exit 1 ;;
esac
