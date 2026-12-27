# Contributing

Bug reports and pull requests are welcome. For anything larger than a fix, open an issue first so we can agree on
the approach.

## Working on the library

```sh
npm ci
npm run lint
npm run typecheck
npm run build
npm test
npm run pack:check
```

`npm run test:live` runs real jobs against the production API. It needs `NOVITORA_API_KEY`; a test key is enough and
costs nothing.

The types and calls in `src/generated/` come from `openapi/openapi.json` and `names.json` and are never edited by hand.
When the API changes, run `npm run generate -- --fetch`.

## Commits and releases

Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/): `feat:` for a new feature,
`fix:` for a bug fix, `docs:`, `test:`, `chore:` and so on. Releases are made from `main` automatically: a `feat`
publishes a minor version, a `fix` a patch. A breaking change stops the release: a new first number is decided by a
person first.

What more there is to say about a release goes into `.release/notes/<version>.md`. It becomes part of its notes.
