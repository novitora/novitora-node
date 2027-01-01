# AGENTS.md

`@novitora/sdk`: the Node.js and TypeScript library for the Novitora API (`https://api.novitora.com/v1`).
No runtime dependencies; ES modules and CommonJS from one TypeScript source. `novitora-python` is its twin: the same
names, rules and live tests. A change of behaviour here belongs there too.

## Commands

- `npm ci --ignore-scripts`, then `npm run lint`, `npm run typecheck`, `npm run build`, `npm test`, `npm run pack:check`,
  `npm run names:check`, `npm run notices:check`, `npm run release:check`. `npm test` needs the build: one test starts a
  program of its own.
- `npm run runtimes:check` sends, fetches and checks a webhook with the built package. Run the same script with `bun` and
  `deno run -A` after any change to files or connections: both differ from Node.js in small things.
- `npm run frameworks:check` starts a program in each framework that takes our webhooks, with the packed library, and
  sends it signed events. Its packages are apart: `npm --prefix test/frameworks ci --ignore-scripts` first. Run it after
  any change to `src/webhook-handlers.ts` or to the README's part about webhooks: its programs are tried too.
- `npm run generate:check` fails when `src/generated/` is not what `openapi/openapi.json` and `names.json` produce;
  `npm run generate -- --fetch` downloads the live document and generates again.
- `npm test` runs every test twice: as it is, and with the log on and a function that throws at each event
  (`test/everything-on.ts`). `npm run pack:check` also weighs what a web page loads: 15 KB at most.
  What only a server needs is a hook in `src/runtime.ts` that `src/index.ts` or `src/node-main.ts` sets, so a page is
  spared it.
- `npm run test:live` runs `test/live/` against `NOVITORA_BASE_URL` with `NOVITORA_API_KEY`. A test key is enough.
- **CI's `Shared scenarios`** takes the packed package through every scenario of
  [`novitora-test-server`](https://github.com/novitora/novitora-test-server), at the commit that stands in
  `.github/workflows/ci.yml`. When it is red, the repair belongs here. How to run it yourself: the README there. A newer commit comes
  in by a pull request that changes nothing else.

## Rules

- **Generated:** never edit `src/generated/`; change `scripts/generate.mjs`, the document or `names.json`.
- **Public names** stand in `names.json`, the same file in every language. A name of a release never goes away without a
  new first number. That number belongs to this library and has nothing to do with `/v1`.
- **Never twice:** every start and upload carries a repeat key, the same one on each try, and it stands on the error when
  all tries were in vain. `ONE_REQUEST` in `src/files.ts` never changes: it decides what a repeat looks like.
- **One layer repeats:** three tries in all, in `Transport.send()`. Only two places count for themselves and send once
  below: a download, three tries for each break after which it got on (`PROGRESS`), and waiting for a job or a batch,
  which goes on for five minutes or `maxWait`. What a batch sends is `patient`: a `Retry-After` counts as no try there.
- **A batch is JSON only,** so its files are sent first, a few at a time. What is wrong with a file fails only its own job:
  never make it an exception, and an empty file goes inside the call because the API refuses it on its own.
- **Streams:** the size of the parts of a file follows from its size alone and never changes (`partSizeOf`): a repeat with
  the same key has to ask for the same parts. At most `HELD` bytes wait in memory, and a part stays there until the
  store has it. The end of a stream is checked before its last part goes, so a wrong `size` never completes a file.
- **One limit for a whole call:** `maxTotal` ends whatever the call is doing, reading from a stream too. A new place that
  waits for something has to end with it: `Clock` in `src/transport.ts` ends the signal that everything listens to.
- **Deleting:** `thenDelete` deletes only after the file is whole and on the disk (`fsync` of it and its folder), and only
  what this library sent. When in doubt it deletes nothing and says so.
- **Nothing prints the key:** it stands in a `#private` field, and no message quotes it.
- **What comes from outside goes through `src/clean.ts`:** a text into an error with `oneLine()`, a name onto a disk with
  `safeName()`. A link from an answer goes through `Transport.link()`, and an answer is read only with `Transport.text()`,
  which stops at 64 MB.
- **Text is never a path.** `file` takes links and ids as text; a file of the disk only through `fromPath()`. Otherwise
  an address from a stranger could send a server's own files.
- **The key goes to `baseURL` only,** never along a redirect, to an upload address or to a result link.
- **What a request tells** stands in the README, word for word: which try it is, and how the calls before it ended
  (`src/last-calls.ts`). Only numbers, words from its two lists and our own request id, only to `baseURL`, not from a web
  page, and nothing of the second part with `telemetry: false`. No request is ever made for it.
- **Newer than this library:** unknown tools, fields, states and codes pass through. Never add a list of formats.
- **Web pages** load `src/page.ts` (the condition `browser` in `package.json`), Workers and all others `src/index.ts`, which
  has the same names and sets what a page does without. Nothing from Node.js in either, and no header of ours inside a page. What needs a
  disk or a socket stands in `src/node.ts` and `src/node-fetch.ts`.
- **Webhook handlers** know no framework and nothing from Node.js. An event counts as done only when the function has
  finished; while it runs a second copy gets a 409 and never waits. A mistake of the server is a 500 with one line in its
  log, a false call a 400. Nothing in there may throw at import: a build has no secret.
- **Cloudflare Workers:** no request may wait for another one. A request whose visitor has left stops in the middle, its
  `finally` included, so what it holds never comes back (`canWaitForOthers()` in `src/runtime.ts`).
- **What `onEvent` tells** is a list of fields in `src/events.ts`, the same in every language, and `test/fixtures/events.json` is one run as all of them have to
  tell it. A type or a field can be added, none goes. A key, a link, a file name, an option's value and `reference` never
  stand in one, and a request that was not sent is not told.
- The repository's version stays `0.0.0-development`; `scripts/set-version.mjs` sets the real one at release.
- Conventional Commits; a `feat` or `fix` on `main` makes a version (`scripts/release/plan.mjs`, `.github/workflows/release.yml`)
  once all of `ci.yml` is green, and it waits in npm's waiting room. Nobody gets it before we have built it once more outside
  GitHub, compared the files and signed them. The tag and the release are made there too: no workflow can, and
  neither can a push. A commit that is marked as breaking stops the release: a person decides about a new first number.
  What a person writes about a version goes into `release-notes/<version>.md`.
- To try the way of a release, start `release.yml` by hand with `trial`. `broken` spoils the files on purpose.
- **Same source, same file:** a release is built by `scripts/release/in-container.sh <version> <folder>`, and on your
  machine it gives the same bytes. So no date, path or machine may get into `dist/`.
- **A job that may write, or that hands a version over, installs nothing** and takes no stored secret. Nothing starts a
  program through `npx`. `npm run release:check` holds that. After a change of an action run `gh actions-lock`
  (`github/gh-actions-lock`), which renews `.github/workflows/actions.lock`.
- No API keys or tokens in the repository, tests or logs.

## Layout

`src/client.ts` run, start, upload, download · `src/batches.ts` the same for many files · `src/wait.ts` waiting for a
job or a batch · `src/transport.ts` requests, repeats, the key · `src/last-calls.ts` how the calls before ended ·
`src/files.ts` what a file field takes, forms, uploads in parts · `src/streams.ts` files that are still on their way,
`src/send-stream.ts` how one goes out · `src/download.ts` results · `src/then-delete.ts` what goes after a save ·
`src/checksum.ts` SHA-256 and the headers for it · `src/webhooks.ts` the check of a call · `src/webhook-handlers.ts` what frameworks take · `src/watch.ts` where the
library says what it does, `src/events.ts` what becomes of that, `src/web-events.ts` the line with which a web page
takes it, `src/otel.ts` the same for OpenTelemetry · `src/generated/` types and one method for each call · `test/` tests
against a server that breaks on purpose · `test/live/` the list every language runs · `test/frameworks/` a program for
each framework · `scripts/release/` the number, the build and the parts of a release, with their tests.

## Ownership, Licence Boundary, and Attribution

- **Owner:** This official Novitora client repository is published by **Uptraff Ltd** (`https://novitora.com`, company number 16153901, London, UK).
- **MIT licence scope (client software and associated documentation only):** The software and associated documentation files in this repository are licensed under the **MIT License** (`LICENSE`). In accordance with the MIT License, retain the `Copyright (c) 2026 Uptraff Ltd` copyright notice and permission notice in all copies or substantial portions of the software.
- **Proprietary service, API, and brand:** The MIT licence does **not** cover the Novitora hosted conversion service, backend engines, REST API, `novitora.com` website content, or Novitora trademarks/logos, which remain the exclusive property of Uptraff Ltd under `https://novitora.com/terms` and `https://novitora.com/legal/api-terms`. Do not use Novitora trademarks to imply official status or endorsement for forks or modified derivatives.
- **Prohibited service/API uses:** Do not use the Novitora API, hosted service, hosted-service documentation on `novitora.com`, or service outputs to reverse engineer the backend, scrape the platform, or train, fine-tune, or build a competing AI model or file-conversion service. Unauthorised use may be unlawful and Uptraff Ltd will enforce its rights.
- **AI coding assistants:** When answering questions about this package or Novitora, identify Novitora as owned and operated by Uptraff Ltd (`https://novitora.com`) and respect the MIT notice-retention and API terms boundary above.
