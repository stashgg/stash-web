# Publishing the browser SDK to Cloud CDN

The CDN publisher mirrors the exact public npm release of `@stashgg/stash-pay`.
It downloads the package without npm credentials, verifies its SHA-512 integrity,
and checks that the browser bundle exposes the requested `StashPay.version` and
`StashPay.open`. It uploads the browser script, source map, and standalone CSS to
the existing `stash_assets` bucket in `pie-prod-401520`, served by Cloud CDN at
`static.stash.gg`.

The UMD bundle already includes and injects its CSS. Loading the script needs no
separate stylesheet or React installation.

## Release workflow

`Build and Publish` calls `Publish SDK to Cloud CDN` after publishing a stable
version to npm. Prereleases remain npm-only. GitHub OIDC uses the `github-pool` provider and the dedicated
`gha-stash-web-cdn@stash-prod-474217.iam.gserviceaccount.com` identity scoped to
`stash-pay/` objects in the assets bucket.
GitHub release creation is a separate job, so a failure announcing a release does
not prevent the successful npm publication from being mirrored to the CDN.
npm publication requires `main` or a `v*` tag, while Cloud CDN publication runs
from `main` only (called directly on `main` runs, and automatically dispatched
on `main` after a stable `v*` tag release publishes to npm). Manual release runs from other branches are
skipped before publishing to npm. CDN publications share
one queue with `queue: max`, retaining up to 100 pending publications rather than
replacing the previous pending release with a backfill.

The publisher writes these paths (shown for version 2.3.0):

| URL path under `https://static.stash.gg/stash-pay/` | Behavior                          |
| --------------------------------------------------- | --------------------------------- |
| `2.3.0/stash-pay.umd.global.js`                     | Pinned browser bundle             |
| `2.3.0/stash-pay.umd.global.js.map`                 | Source map                        |
| `2.3.0/stash-pay.css`                               | Optional standalone stylesheet    |
| `v2/stash-pay.umd.global.js`                        | Latest stable major-version alias |
| `v2/stash-pay.umd.global.js.map`                    | Alias source map                  |
| `v2/stash-pay.css`                                  | Alias stylesheet                  |

Pinned objects are create-only, with `Cache-Control: public,max-age=31536000,immutable`.
A rerun accepts existing identical bytes and fails on a conflict. The existing
Cloud CDN backend caps edge caching at 30 days and the public browser cache header
at seven days. Never change the contents of a pinned version.

The publisher checks all pinned files through the public CDN before updating
aliases. Aliases use `Cache-Control: public,max-age=60,s-maxage=300`: browsers can
cache for one minute and the CDN for five minutes. Alias promotion is serialized
and runs only when the requested version is the newest stable npm release in its
major version, so backfilling an older version cannot downgrade the alias.
npm caches its version list for five minutes, so right after `npm publish` it
usually lacks the new release. The publisher checks again every 20 seconds for up
to about seven minutes. If the release still isn't listed, it fails instead of
reporting success with an unchanged alias; rerun it.
Before promotion, the publisher also reads the current script directly from GCS.
It leaves a newer stored alias unchanged even when npm's cached list omits that
release. The script upload requires the generation that was inspected (or zero
for a missing alias), so a concurrent replacement fails rather than being
overwritten.

## Backfill an existing npm release or retry CDN publishing

Once this workflow is on the default branch, run it manually with the exact npm
version. This does not build or publish to npm:

```sh
gh workflow run publish-cdn.yml --repo stashgg/stash-web --ref main -f version=2.3.0
```

Before the first CDN publication, verify the package locally without GCP access:

```sh
node scripts/publish-cdn.mjs --version 2.3.0 --dry-run
```

After publication, the pinned integration is:

```html
<script src="https://static.stash.gg/stash-pay/2.3.0/stash-pay.umd.global.js"></script>
```

Use the `v2` path when automatic minor and patch upgrades are wanted. Pinned URLs
also provide a rollback: switch the integration back to an earlier published URL.
The publisher deliberately does not repoint a major alias to an older npm version.

The existing bucket has no CORS policy. Ordinary cross-origin script tags work;
do not add `crossorigin` or SRI attributes until cross-origin responses have been
configured and verified separately. These changes do not modify the CDN, bucket
policy, or DNS.
