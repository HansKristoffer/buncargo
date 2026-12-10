# Releasing Buncargo

Release-please owns CLI and BuncargoBar versions and changelogs. Squash PRs with conventional titles: `fix:` for a patch, `feat:` for a minor, and `feat!:`/a breaking-change footer for a major. The `PR title` check (`.github/workflows/pr-title.yml`) enforces this; editing a title or body reruns only that check, not CI. GitHub reports a base-branch change as an edit too, so after retargeting a PR, push to it (or close and reopen it) to rerun CI. Do not edit versions or changelogs manually.

The combined release PR tracks the root package (CLI plus relay) and `menubar/` separately. Root tags remain `v*`, bar tags `bar-v*`. Keep the root component's `package-name` empty: changing it breaks recognition of combined release metadata.

## Release graph

Merging the release PR triggers `.github/workflows/release.yml`:

1. Release-please creates the appropriate tags/releases. `scripts/release-targets.cjs` also resolves already-created releases at this exact commit for retries.
2. `deploy-connect.yml` builds a checksummed Linux relay artifact, uploads it for inspection, and deploys it to Hetzner. It validates HTTP health, relay TLS, and authenticated transport before allowing clients to ship. A bar-only release verifies the running server and skips rebuilding it.
3. `publish.yml` builds and verifies the npm tarball, runs the suite in three serial shards and checks the Docker contracts, as parallel jobs (`stage: candidate`), while the relay deploys, so the deploy and the candidate overlap. Its upload (`stage: publish`) and the bar workflow wait for the server gate, and the upload also waits for the candidate.

The workflow explicitly invokes downstream jobs; no workflow listens for the tags it creates. Release Please uses the `RELEASE_PLEASE_TOKEN` secret when it exists, so its release PR starts CI; without it, close and reopen the release PR to start CI. A deployment failure blocks client publication. The initial server launch fails closed; subsequent failed activations restore the previous release directory.

## Credentials and state

Repository Actions secrets `CONNECT_DEPLOY_KEY` and `CONNECT_KNOWN_HOSTS` provide the dedicated SSH deploy identity and pinned host keys, and optional `CLOUDFLARE_API_TOKEN` syncs `/etc/buncargo-connect/cloudflare.token` on Hetzner before activation (triggering re-activation when rotated). The SQLite encryption key remains on Hetzner under `/etc/buncargo-connect/`. Operating the relay: [connect](internals/connect.md#relay).

Build outputs live under `/opt/buncargo-connect/releases/<commit>`; the current symlink is activated atomically. Persistent database/certificate state is under `/var/lib/buncargo-connect/`. Certificate renewal may reconnect frpc clients. Inspect the three systemd journals and verify `/healthz` when investigating failures.

## Reruns

Rerun the failed release workflow after correcting credentials or infrastructure. Release targets are recovered from GitHub releases whose tags point at the run commit, even when release-please creates nothing new. Never guess a release from the latest unrelated tag.

Server deployment depends on `cli_released`, independently of `publish_npm`. An npm version already present must not prevent a missing/failed server deployment from running. Reinstalling the same checksummed server artifact and activating the same commit is safe. Existing npm versions and complete bar assets remain skipped by their existing publication logic. API errors fail the job rather than being interpreted as missing releases.

Manual publication workflows remain operator escape hatches; use the normal release workflow so the server gate is enforced.

## PR checks and npm identity

The release PR needs its required checks before merging. Without `RELEASE_PLEASE_TOKEN` it is created with the built-in token, whose events start no workflows: close and reopen the PR, or select **Approve workflows to run** when GitHub asks. Manual dispatch runs do not satisfy branch protection. Publication consumes the verified tarball and uses npm trusted publishing: package `buncargo`, owner `HansKristoffer`, repository `buncargo`, calling workflow `release.yml`, no environment, publish permission.

Release workflows run in order; do not auto-merge release PRs. The GitHub release can exist before its npm publication or downloadable bar assets complete. Check the Release run before announcing availability.

GitHub documents this token behavior in [Triggering a workflow](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow#triggering-a-workflow-from-a-workflow).
