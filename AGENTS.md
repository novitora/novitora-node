# AGENTS.md

`@novitora/sdk`: the Node.js and TypeScript client for the Novitora file conversion API (`https://api.novitora.com/v1`).
Zero runtime dependencies; ESM and CommonJS builds from one TypeScript source.

## Commands

- `npm ci --ignore-scripts`, then `npm run lint`, `npm run typecheck`, `npm test`, `npm run build`, `npm run pack:check`.
- `npm run generate:check` fails when `src/generated/` is not what `openapi/openapi.json` produces;
  `npm run generate -- --fetch` downloads the live spec and regenerates.
- `npm run test:live` runs real conversions on that key's account against production with `NOVITORA_API_KEY`; run it only when asked.

## Rules

- Never edit `src/generated/`; change `scripts/generate.mjs` or the spec.
- Starting a conversion is retried only on 429 and 503 (`retry: "refusals-only"`): any other retry could run a
  conversion twice. Reads and deletes use `"idempotent"`.
- Keep the public surface in `src/index.ts` backwards compatible within a major version; the major follows the API's
  `/v1`.
- The repository's version stays `0.0.0-development`; `scripts/set-version.mjs` sets the real one at release.
- Conventional Commits; a `feat` or `fix` on `main` releases (`.releaserc.json`, `.github/workflows/release.yml`).
- No API keys or tokens in the repository, tests or logs.

## Layout

`src/` client (`client.ts` operations, `core.ts` HTTP, retries and auth, `errors.ts`, `uploads.ts`), `src/generated/`
generated types, `scripts/` generator, build and release helpers, `test/` unit tests with a fake `fetch`,
`test/live/` production checks, `.release/` pinned release tooling.
