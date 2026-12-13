# Release Runbook

Unified release workflow: `.github/workflows/release.yml`. Beta is a product label, not a release channel—channels remain `stable` and `nightly` (plus `preview` for maintainer test builds).

## Channels and triggers

- **Stable (`channel=stable` on `main`, or pushing a `vX.Y.Z` tag):** Manual dispatch promotes the commit from the **highest published nightly version** using its base version unless overridden. Pushing a `vX.Y.Z` tag ships that exact commit. Finalization commits version bumps to `main` using `RELEASE_APP_ID` / `RELEASE_APP_PRIVATE_KEY`.
- **Nightly (`push` to `main`, or `channel=nightly` on `main`):** Triggered automatically on every push or pull request merge to `main`, or manually via `workflow_dispatch` with `channel=nightly` on `main`. Runs the full release verification and packaging pipeline (`quality`, `test`, `test_web`, `test_server`, multi-platform desktop builds, and smoke/launch checks) before publishing a GitHub prerelease (`make_latest=false`), the `nightly` desktop updater channel, and the `nightly` npm dist-tag when enabled. Does not bump versions on `main`.
  - Version format: next patch version (`major.minor.(patch + 1)-nightly.YYYYMMDD.<run_number>`, tag `v...`), computed from the higher of `apps/desktop/package.json` and the latest stable `vX.Y.Z` tag.
  - Automatic push-to-`main` nightlies skip pure single-commit `chore(release): prepare vX.Y.Z` manifest-only bumps and commits with `[skip nightly]` in the head commit subject or on its own body line.
  - Pause/resume automatic push-to-`main` nightlies (does not block manual `channel=nightly` or stable releases): `gh variable set PAUSE_NIGHTLY -b true -R poppinzhang/Sunbringer` / `gh variable delete PAUSE_NIGHTLY -R poppinzhang/Sunbringer`.
- **Preview (`channel=preview`, any branch—default dispatch channel):** Exercises build, signing, notarization, and smoke tests into a **draft** GitHub release and skips npm, AUR, and announcements. **Never publish a preview draft or push a test tag**—there is no dry-run tag path (any non-nightly `v*` tag publishes stable), and published preview tags hide nightlies from the update feed. Rebase onto `main` before dispatching `preview`.
- **PR macOS previews:** Applying the `preview:mac` label triggers a two-workflow split (`desktop-macos-preview.yml` builds the untrusted JS bundle; `desktop-macos-preview-publish.yml` checks that the PR author is a bot or has repository write access, packages/signs using `main`, and publishes to rolling `desktop-preview`). One-shot per commit; label is removed automatically.

## Critical release invariants

- **Server self-update ordering:** Connected servers update to the exact client version by downloading the GitHub Release CLI archive (or `npx sunbringer@<version>`). Keep the release graph order strictly: `release` (CLI archives + `SHA256SUMS` + desktop installers) → `publish_cli` (`sunbringer` npm launcher). Never publish clients before the archives exist.
- **Standalone CLI archives & Node pin:** `engines.node` in root `package.json` must stay exact (Node SEA builds reject mismatches). There is no macOS x64 CLI archive (SEA is unsupported there; x64 desktop uses Electron).
- **Smoke fixture:** `scripts/fixtures/desktop-launch` is intentionally an old SQLite snapshot to verify forward migrations on packaged builds—never regenerate it on schema changes.

## Channel switches

Only the GitHub release (desktop installers, checksums, and desktop update manifests) ships by default. Every other channel is off until its repository variable is `true`, so a release needs no secrets to start with. Set the variable once the channel's credentials exist:

- `RELEASE_CLI_ARCHIVES`: attach standalone CLI archives (`sunbringer-*.tar.gz` / `sunbringer-*.zip`) to the GitHub release (Linux CLI archives are always built internally for the Windows WSL runtime).
- `RELEASE_NPM`: the npm launcher (`publish_cli`). Requires `RELEASE_CLI_ARCHIVES=true` and npm Trusted Publishing.
- `RELEASE_AUR`: the AUR package. Needs `AUR_SSH_PRIVATE_KEY`.
- `RELEASE_FINALIZE`: commit stable version bumps back to `main` (`finalize`). Needs `RELEASE_APP_ID` and `RELEASE_APP_PRIVATE_KEY`.
- `RELEASE_DISCORD`: the release announcement. Needs the Discord webhook secrets.
- `MOBILE_RELEASE`: mobile build workflows (EAS preview and production, showcase screenshots). Those workflows still target Blacksmith runners and a Blacksmith sticky disk; move them to runners this repository has before turning the variable on.

Desktop signing is separate: without the Apple or Azure secrets the macOS or Windows build ships unsigned.

## Update feed

The desktop updater takes the higher version from GitHub's `releases.atom` and the `update-feed` release's `nightly.json`. It can also scan the GitHub API if Atom has no nightly. **Never delete the `update-feed` release.**

- **Retrying a release.** Once a higher nightly ships, start a fresh run on `main`. Retrying an older run can use an old workflow that predates the rollback check.
- **Pointer failure.** Each successful nightly run verifies and repairs `nightly.json` against the highest published nightly version and checks it at the public download URL. If verification fails, check the download and the GitHub release assets, then rerun `update_feed` or trigger the next nightly (next push to `main` or manual `channel=nightly`).
- **Atom warning.** Older installs rely on the first nightly among GitHub's ten most recent tags. GitHub can lag just after publication. If the warning persists, inspect the tags in the job log. Only remove confirmed stray tags. Converting a release to a draft leaves its tag in place.
- **To pull a bad nightly:** delete its release and tag, run `gh release delete-asset update-feed nightly.json` (so installs fall back until `update_feed` is rerun or the next nightly—via a push to `main` or manual `channel=nightly`—rewrites it), and move npm's `nightly` dist-tag back with `npm dist-tag add sunbringer@<last-good> nightly`.

## Mobile releases

- **iOS TestFlight / App Store:** Merges to `main` publish compatible OTAs and build TestFlight prereleases (`testflight` profile at `3.0.0`). To cut an App Store build, dispatch **Mobile EAS Production** (`mode=build`, `profile=production`, `platform=ios`, explicit version). Before shipping `3.0.0` to the App Store, advance `build.testflight.env.SUNBRINGER_MOBILE_VERSION` in `apps/mobile/eas.json` to the next unreleased major.
- **Android APK mirror:** `.github/workflows/mobile-android-apk.yml` polls Google Play Alpha hourly and mirrors new Play-signed universal APKs to `android-beta-<build-number>` prereleases (`GOOGLE_PLAY_SERVICE_ACCOUNT_JSON`). Nightlies attach the latest internal-testing APK when available.

## Windows payload topology and update validation

Windows packages the bundled server and its unpacked native modules in `resources/server.asar` (+ `server.asar.unpacked`) and embeds the matching-architecture Linux CLI archive as `resources/wsl-runtime.tar.gz` + SHA-256 sidecar (passed via `--wsl-runtime`). Avoid whole-package smart unpacking (keeps unpacked file counts and NSIS differential blockmaps bounded). `scripts/build-desktop-artifact.ts` enforces all structural, native-load, and WSL archive checks at build time.

## One-time credentials setup

### npm OIDC trusted publishing

Configure `sunbringer` on npm with GitHub Actions Trusted Publishing for `.github/workflows/release.yml` (the workflow publishes only the `sunbringer` launcher tarball via `npm publish --provenance`). Set the publisher's environment to `production`, which `publish_cli` declares.

### Apple signing and notarization (macOS)

- **Secrets:** `CSC_LINK` (base64 `.p12`), `CSC_KEY_PASSWORD`, `APPLE_API_KEY` (raw `.p8`), `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`, `MACOS_PROVISIONING_PROFILE` (base64 profile for `com.sunbringer.app`).
- **Variables:** `APPLE_TEAM_ID`.
- The packager only enables passkey entitlements (`keychain-access-groups`, `com.apple.developer.web-browser.public-key-credential`) present in the provisioning profile; regenerate and re-upload `MACOS_PROVISIONING_PROFILE` after Apple approves managed capabilities.

### Azure Trusted Signing (Windows)

Set secrets `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`, `AZURE_TRUSTED_SIGNING_ENDPOINT`, `AZURE_TRUSTED_SIGNING_ACCOUNT_NAME`, `AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME`, and `AZURE_TRUSTED_SIGNING_PUBLISHER_NAME` with an Entra service principal granted Trusted Signing permissions.

## Ongoing stable release checklist

1. Verify the latest nightly (desktop launch, `npm view sunbringer@<version> version`, remote server update + DB migration smoke test).
2. Dispatch **Release** on `main` with `channel=stable` (leave `version` blank unless overriding the nightly's base version).
3. Confirm `Resolve release commit` matches the verified nightly, then verify `release` → `publish_cli` succeed.
4. Smoke-test the published artifacts.
