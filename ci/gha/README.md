# Release on GitHub Actions

`.github/workflows/release.yml` does what the Concourse `flash-app` pipeline
(`ci/flash-pipeline.yml`) did: unit tests, three image builds, a versioned
release, and the image bump pull request in lnflash/charts.

## Modes

The repository variable `RELEASE_MODE` controls writes.

| Value | Effect |
| --- | --- |
| unset or `shadow` | Builds and computes everything and writes nothing. The run summary shows the version, the notes and the chart diff it would have produced. Safe next to Concourse. |
| `live` | Pushes images, tags and publishes the release, opens the charts pull request. Only on `main`. Pause the Concourse pipeline first. |

To roll back, set `RELEASE_MODE` back to `shadow`. Before unpausing Concourse,
set its version file (`app-version` in the GCS bucket `flash-concourse`) to the
newest release tag. Concourse reads its last version from that file, which the
workflow never updates, so without this step it would reuse version numbers
that were already released.

## Credentials

Nothing is needed for shadow mode. Live mode needs two things.

**Docker Hub push** to `lnflash/flash-app`, `lnflash/galoy-app-migrate` and
`lnflash/galoy-app-websocket`. Either:

- OIDC, no stored secret. Needs a Docker Team or Business organization. Create
  an OIDC connection with the subject rule
  `repo:lnflash/flash:ref:refs/heads/main`, then set the variable
  `DOCKERHUB_OIDC_CONNECTIONID` (and `DOCKERHUB_ORGANIZATION` if it is not
  `lnflash`).
- Or an access token: variable `DOCKERHUB_USERNAME` and secret
  `DOCKERHUB_TOKEN`, scoped read and write to those three repositories.

**Write access to lnflash/charts**, to push `bot-bump-flash-image` and open the
pull request. The built-in token cannot do this, and a pull request it opened
would not start the charts checks. Either:

- A GitHub App installed on lnflash/charts only, with Contents and Pull
  requests set to read and write. Set the variable `FLASH_CI_APP_CLIENT_ID`.
  Add the secret `FLASH_CI_APP_PRIVATE_KEY`, or leave it out to sign in with
  OIDC if the app is private to the organization.
- Or the secret `CHARTS_PAT`: a fine-grained token on lnflash/charts with the
  same two permissions.

The GitHub release and tag use the built-in token. The version comes from the
newest release tag, so the GCS bucket `flash-concourse` is no longer read.

## Differences from Concourse

- The pull request title carries the short commit, as the old script meant it
  to. Concourse left it empty.
- Runs are queued one at a time. If several commits land while one is running,
  only the newest waits; the ones between are skipped and their commits ship
  in the next release.
- Unit tests install with `yarn install --frozen-lockfile` instead of the
  bundled dependency tarball.

## Scripts

- `release-version.sh` picks the next version and writes the notes.
- `bump-chart.sh` edits a charts checkout and writes the pull request body.

Both run locally against clones and write nothing outside their output folder.
