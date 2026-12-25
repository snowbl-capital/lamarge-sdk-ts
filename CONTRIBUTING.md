# Contributing

This repository mirrors each release of `@lamarge/sdk` from LaMarge's repository, where the package is developed next to the server and the API contract. Issues are welcome here. Pull requests are not merged here: a maintainer makes the change upstream, and the next release brings it back.

## Checks

`.github/workflows/ci.yml` runs them on every push:

```sh
bun install --frozen-lockfile
bun run check   # generated API types, typecheck, unit tests, build, packed package
```

The packed package is imported by Node 22.12, the oldest Node it supports.

## Vectors

`tests/vectors` holds copies of what LaMarge's repository is the authority for; they change only there:

| File | Authority |
| --- | --- |
| `openapi.json` | the API's public contract, from which `src/generated/api.ts` is generated (`bun run api:check`); added at each release |
| `lighter.json` | Lighter's signing vectors, which the server's port also passes |

## Releases

Versions are `0.MINOR.PATCH`: a feature, a breaking change or a newly pinned deployment raises `MINOR`, a fix only `PATCH`. A prerelease (`0.19.0-rc.1`) goes to npm's `next` dist-tag.

A release lands upstream: `package.json`'s version and its dated `CHANGELOG.md` section (`## [X.Y.Z] - YYYY-MM-DD`) merged into LaMarge's `main` commit the package here and tag it `vX.Y.Z`. The tag runs `release.yml`: it checks the package again, publishes it to npm by trusted publishing, with provenance, and creates the GitHub release from the changelog. Releases up to 0.18.0 are tagged `sdk-vX.Y.Z`.
