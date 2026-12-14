# Contributing

## Setup

You need Node.js 22 or later and pnpm (the version in `package.json`'s `packageManager`).

```sh
pnpm install
pnpm exec vp check   # format, lint, and type check
pnpm exec vp test run    # tests
pnpm exec vp pack    # build dist/
```

## The API client

`scripts/generate-api.ts` writes the API client's methods (`src/api/methods.ts`) and their parameter types (`src/api/params.ts`) from `tests/openapi.json`, a copy of the instance's OpenAPI file. Do not edit the two files by hand. The scripts need Node.js 22.18 or later, which runs TypeScript.

```sh
pnpm run api:update     # copy https://ottertrail.dev/openapi.json into tests/, then generate
pnpm run api:generate   # generate again from tests/openapi.json
```

`tests/api-operations.test.ts` fails when an operation of `tests/openapi.json` has no method with its HTTP method and path, or when a method names an operation that the file does not have.

## Commits

Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/), for example `feat: add track()` or `fix: trim tabs in user IDs`.

## Releasing

Versions follow [semantic versioning](https://semver.org/). The GitHub releases are the changelog: there is no `CHANGELOG.md`.

1. Change `version` in `package.json`, and commit it alone as `chore: release 0.1.0`.
2. Push the commit to `main`.
3. Wait until CI passes on that commit.
4. Push the tag: `git tag v0.1.0 && git push origin v0.1.0`.

The release workflow checks that the tag matches the version, then tests, builds, and publishes to npm with provenance, and creates the GitHub release with generated notes. A version with a hyphen, such as `0.2.0-beta.1`, is published with the npm tag `next` and marked as a prerelease.

A version that npm has already, such as one published by hand, is not published again: the workflow only creates its GitHub release. So a run that failed after publishing can run again.
