# Contributing to port2qr

Thanks for helping. Bug reports, documentation fixes, and pull requests are welcome. Report
security issues privately as described in [SECURITY.md](SECURITY.md), never in a public issue.

## Development setup

You need Node.js 22 or newer and Git. The automated tests use a fake `cloudflared`, so a real one
is only needed to try the CLI by hand.

```bash
git clone https://github.com/kturnal/port2qr.git
cd port2qr
npm install
npm link        # optional: puts your working copy on PATH as `port2qr`
```

`port2qr` has one runtime dependency (`qrcode-terminal`) and no build step. Keep it that way unless
there is a strong reason.

## Tests

```bash
npm run check            # syntax-check the CLI, its modules, and the scripts
npm test                 # every test
npm run test:unit        # unit and package tests (test/*.test.mjs)
npm run test:lifecycle   # CLI lifecycle tests (test/integration/)
```

- The **lifecycle tests** run the real `bin/port2qr.mjs` as a child process with a fake
  `cloudflared` on a private `PATH` and loopback-only origins, and assert output, exit codes, and
  that every owned process is gone afterwards. They need no network access or Cloudflare account,
  and run on Linux, macOS, and Windows.
- On Linux, also run the lifecycle tests under a PID 1 that does not reap orphans, as CI does:

  ```bash
  sudo unshare --pid --fork --mount-proc "$(command -v node)" --test test/integration/cli-lifecycle.test.mjs
  ```

- Add or update tests with every behavior change. New CLI forms need an example in the README; a
  test parses every `port2qr` example there.

## Continuous integration

`.github/workflows/test.yml` runs on every push and pull request with read-only permissions. Its
job names are used as required checks for `main`, so keep them stable:

| Job                                          | Runner  | Runs                                                   |
| -------------------------------------------- | ------- | ------------------------------------------------------ |
| `Unit tests (Node.js 22/24/26)`              | Ubuntu  | `npm run check`, `npm run test:unit`                   |
| `Lifecycle tests (Linux, Node.js 22/24/26)`  | Ubuntu  | `npm run test:lifecycle`, plus the non-reaping PID 1 run |
| `Lifecycle tests (macOS, Node.js 24)`        | macOS   | `npm run test:lifecycle`                               |
| `Lifecycle tests (Windows, Node.js 24)`      | Windows | `npm run test:lifecycle`                               |

Each `22/24/26` row is one job per Node.js version, for example `Unit tests (Node.js 22)`.

When a new Node.js line enters LTS, add it to both matrices; when a line reaches end-of-life, remove
it and raise `engines.node` in `package.json` and `package-lock.json`. `test/runtime-support.test.mjs`
keeps the README, the lockfile, and the CI matrix aligned with `engines.node`.

### Real Quick Tunnel smoke test

`.github/workflows/quick-tunnel-smoke.yml` is run manually (**Actions → Quick Tunnel smoke test → Run
workflow**) and is never a required check. It installs a real `cloudflared`, exposes a disposable
loopback server that only returns a random marker, fetches the marker through the public URL (which
is masked in the log), and verifies that nothing is left running. Run it before each release.

## Pull requests

- Keep each pull request focused on one issue and reference it (`Closes #123`).
- Run `npm run check` and `npm test` before pushing.
- Never weaken the safety rules: user commands run without a shell, origins stay loopback-only, and
  no authenticated or production-tunnel mode is added.

## Releasing

Releases are published by `.github/workflows/release.yml` when a `vX.Y.Z` tag is pushed. It uses
npm trusted publishing (GitHub Actions OIDC), so no npm token is stored anywhere. Before the very
first release, a maintainer completes the [bootstrap](#first-npm-publication-one-time-bootstrap) and
[trusted publisher](#trusted-publisher-one-time-setup) setup below; later releases need neither.

### First npm publication (one-time bootstrap)

A trusted publisher is configured in a package's settings on npmjs.com, and a package that has
never been published has no settings page (the registry returns E404 for `port2qr`). The first
release therefore needs a short, maintainer-driven bootstrap that creates the package without
using the release version. It is based on npm's
[staged publishing](https://docs.npmjs.com/staged-publishing/) and
[trusted publishing](https://docs.npmjs.com/trusted-publishers/) guides.

You need publish rights on npmjs.com with two-factor authentication enabled, Node.js 22.14 or newer,
and npm 11.15.0 or newer for `npm stage` (the commands below run it through `npx`).

1. **Recheck the name.** `npm view port2qr` must still fail with E404. If the package exists and is
   not ours, stop: the release needs a new name.
2. **Stage a throwaway version from a scratch clone.** Never stage or publish the release version
   (for example `1.2.0`) here: the release workflow refuses any version that is already on npm, and
   npm does not document whether a staged version can be reused.

   ```bash
   git clone https://github.com/kturnal/port2qr.git port2qr-bootstrap
   cd port2qr-bootstrap
   npm ci
   npm version 0.0.0-bootstrap.0 --no-git-tag-version
   npx --yes "npm@^11.15.0" login
   npx --yes "npm@^11.15.0" stage publish --tag bootstrap
   ```

   Staging needs no two-factor prompt. Because the package is new, npm also publishes a public
   placeholder version, `0.0.0-stage`. That placeholder contains none of our code; the staged
   `0.0.0-bootstrap.0` stays private until someone approves it.
3. **Reject the staged version.** On npmjs.com, open `port2qr` → **Staged Packages**, select
   `0.0.0-bootstrap.0` and choose **Reject**, confirming with two-factor authentication. You can
   also run `npx --yes "npm@^11.15.0" stage list port2qr` to find the stage ID and reject it from the
   CLI. Never approve it. Delete the scratch clone afterwards.
4. **Check the result.** `npm view port2qr versions` lists only `0.0.0-stage`, and
   `npm view port2qr@<release-version> version` still fails with E404. The release workflow treats
   that E404 as "not yet published", so the release version stays available.

Until the first release, `npm install port2qr` resolves to the empty placeholder, so do the
bootstrap shortly before releasing.

### Trusted publisher (one-time setup)

Configure the trusted publisher **when the release candidate is ready to tag**, after the smoke test
has passed: npm expires a new configuration that has not completed a successful publish within
2 days, and an expired configuration cannot be edited.

1. On npmjs.com, open `port2qr` → **Settings** → **Trusted publishing** and add a GitHub Actions
   publisher. Every field is case-sensitive:

   | Field                | Value         |
   | -------------------- | ------------- |
   | Organization or user | `kturnal`     |
   | Repository           | `port2qr`     |
   | Workflow filename    | `release.yml` |
   | Environment name     | `npm`         |

2. Under **Allowed actions**, also allow direct `npm publish`. New configurations allow only
   `npm stage publish`, and `release.yml` publishes directly with `npm publish`. `npm dist-tag` is not
   needed. A configuration cannot be edited later, so if a field is wrong, delete it and add a new one.
3. Push the release tag (see below) within the 2-day window.
4. After the first release, optionally set **Publishing access** to **Require two-factor
   authentication and disallow tokens**. This does not affect trusted publishing. Also consider
   protecting the `npm` environment and `v*` tags in the repository settings.

The workflow publishes from a GitHub-hosted runner with `id-token: write` and npm 11.5.1 or newer,
from this public repository, whose URL matches `repository.url` in `package.json`. Those are npm's
conditions for trusted publishing with provenance. After the first release,
`npm view port2qr@<version> dist.attestations` shows the provenance attestation, and the npm page
shows a provenance badge.

### For each release

1. In a pull request, set the version without creating a tag, then merge it into `main`:

   ```bash
   npm version 1.2.3 --no-git-tag-version
   ```

2. Run the [Quick Tunnel smoke test](#real-quick-tunnel-smoke-test) on `main`.
   For the first release only, now complete the
   [bootstrap](#first-npm-publication-one-time-bootstrap) and add the
   [trusted publisher](#trusted-publisher-one-time-setup).
3. Tag the merged commit on `main` and push the tag:

   ```bash
   git tag v1.2.3 <commit-on-main>
   git push origin v1.2.3
   ```

The workflow then:

1. checks that the tag matches `package.json` and `package-lock.json`, that the commit is on `main`,
   and that the version is not already on npm or released on GitHub;
2. runs `npm run check` and `npm test`, including the package-content test;
3. publishes the exact verified tarball to npm with provenance;
4. creates the GitHub release with generated notes, the tarball, and its SHA-256 checksum.

Re-running the workflow for a version that is already published stops at the first step without
changing anything. If only the GitHub release step failed, re-run that job.
