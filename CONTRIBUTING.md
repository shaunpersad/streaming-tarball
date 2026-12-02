# Contributing

## Releasing

Publishing a GitHub release publishes the package to npm.

1. Update the version, for example `npm version 2.0.0`. This commits the change and creates the `v2.0.0` tag.
2. Push the commit and the tag: `git push --follow-tags`.
3. On GitHub, create a release from the tag and publish it.
   Mark the release as a pre-release to publish it under the `next` tag on npm, so `latest` stays on the last stable version.

The release workflow runs the full CI workflow first, then publishes the exact build that CI tested.
It stops if the release tag does not match the version in `package.json`.
To check a release locally without publishing it, run `npm run build` and then `npm publish --dry-run`.

The workflow uses npm trusted publishing, so the repository needs no npm token.
On npmjs.com, the package's trusted publisher must name the repository `shaunpersad/streaming-tarball`, the workflow file `release.yaml`, and the environment `npm`.

## Development
Building needs the Node.js version in `.nvmrc`. The published package supports Node.js 18 and later.

- `npm test` runs the tests on Node.js, inside workerd, and in Chromium, Firefox, and WebKit. Run `npx playwright install` once first. To run one runtime, add `--project node`, `--project workerd`, or `--project 'browser*'`.
- `npm run coverage` runs the Node.js tests and fails if any line or branch in `src` has no test. CI runs it too.
- `npm run lint` and `npm run typecheck` check the code.
- `npm run build` builds ES module and CommonJS files into `dist`.
- `npm run check:package` checks the package exports with publint and Are the Types Wrong.
- `npm run smoke` runs the built package in every test runtime. `npm run smoke:node` runs it from CommonJS and ES modules on the current Node.js.

## Test fixtures
Most tests check archives made by real tar writers against what Python's `tarfile` reads from the same bytes.
`test/fixtures/archives.ts` holds those archives. To rebuild it, run `python3 test/fixtures/generate.py` on macOS with bsdtar, pax, git, Go, Perl, and Ruby installed.
