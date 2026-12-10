# Contributing

Bug reports and pull requests are welcome. For anything larger than a fix, open an issue first so we can agree on
the approach.

## Working on the library

```sh
npm ci
npm run lint
npm run typecheck
npm test
npm run build && npm run pack:check
```

`npm run test:live` runs real conversions on that key's account against the production API and needs `NOVITORA_API_KEY`.

The wire types in `src/generated/` come from `openapi/openapi.json` and are never edited by hand. When the API
changes, run `npm run generate -- --fetch` and update the client to match.

## Commits and releases

Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/): `feat:` for a new feature,
`fix:` for a bug fix, `docs:`, `test:`, `chore:` and so on. Releases are made from `main` automatically: a `feat`
publishes a minor version, a `fix` a patch.
