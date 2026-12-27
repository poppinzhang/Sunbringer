# Release Runbook

Unified release workflow: `.github/workflows/release.yml`. Beta is a product label, not a release channel—channels remain `stable` and `nightly` (plus `preview` for maintainer test builds). Changing the label strands macOS installs older than `keepMacAppName` in `DesktopUpdates.ts`: they are renamed and do not relaunch, so wait until few remain.

## Channels and triggers

- **Stable (`channel=stable` on `main`, or pushing a `vX.Y.Z` tag):** Manual dispatch promotes the commit from the **highest published nightly version** using its base version unless overridden. Pushing a `vX.Y.Z` tag ships that exact commit. Finalization commits version bumps to `main` using `RELEASE_APP_ID` / `RELEASE_APP_PRIVATE_KEY`.
- **Nightly (`push` to `main`, or `channel=nightly` on `main`):** Triggered automatically on every push or pull request merge to `main`, or manually via `workflow_dispatch` with `channel=nightly` on `main`. Runs the full release verification and packaging pipeline (`quality`, `test`, `test_web`, `test_server`, multi-platform desktop builds, `mobile_android` APK build, and smoke/launch checks) before publishing a GitHub prerelease (`make_latest=false`), the `nightly` desktop updater channel, and the `nightly` npm dist-tag when enabled. Does not bump versions on `main`.
  - Version format: next patch version (`major.minor.(patch + 1)-nightly.YYYYMMDD.<run_number>`, tag `v...`), computed from the higher of `apps/desktop/package.json` and the latest stable `vX.Y.Z` tag.
  - Automatic push-to-`main` nightlies skip pure single-commit `chore(release): prepare vX.Y.Z` manifest-only bumps and commits with `[skip nightly]` in the head commit subject or on its own body line.
  - Pause/resume automatic push-to-`main` nightlies (does not block manual `channel=nightly` or stable releases): `gh variable set PAUSE_NIGHTLY -b true -R poppinzhang/Sunbringer` / `gh variable delete PAUSE_NIGHTLY -R poppinzhang/Sunbringer`.
- **Preview (`channel=preview`, any branch—default dispatch channel):** Exercises desktop and Android builds, signing, notarization, and smoke tests into a **draft** GitHub release and skips npm, AUR, and announcements. **Never publish a preview draft or push a test tag**—there is no dry-run tag path (any non-nightly `v*` tag publishes stable), and published preview tags hide nightlies from the update feed. Rebase onto `main` before dispatching `preview`.
- **PR macOS previews:** Applying the `preview:mac` label triggers a two-workflow split (`desktop-macos-preview.yml` builds the untrusted JS bundle; `desktop-macos-preview-publish.yml` checks that the PR author is a bot or has repository write access, packages/signs using `main`, and publishes to rolling `desktop-preview`). One-shot per commit; label is removed automatically.

## Critical release invariants

- **CLI archive availability:** SSH setup, installers, background service updates and the npm launcher download the CLI archive for an exact version and verify it against `SHA256SUMS`. A client must never ship before its archives exist, so `release` fails when any of the five archives is missing. The optional `publish_cli` job runs only after `release` succeeds.
- **Standalone CLI archives & Node pin:** `engines.node` in root `package.json` must stay exact (Node SEA builds reject mismatches). There is no macOS x64 CLI archive (SEA is unsupported there; x64 desktop uses Electron).
- **Smoke fixture:** `scripts/fixtures/desktop-launch` is intentionally an old SQLite snapshot to verify forward migrations on packaged builds—never regenerate it on schema changes.
- **Managed policy fixtures:** `apps/server/src/policy/fixtures/v*.json` are frozen policy snapshots from shipped releases—never edit or delete their keys on schema changes. On each stable release, copy `apps/server/src/policy/fixtures/current.json` to `vX.Y.Z.json` and freeze any new Windows Group Policy names in `apps/server/src/policy/policyTemplates.test.ts`.

## Channel switches

The GitHub release ships desktop installers, standalone CLI archives, `Sunbringer-<version>-android.apk` and `SHA256SUMS` by default. Stable and nightly releases also include desktop update manifests. Enable each optional channel by setting its repository variable to `true` once its credentials are ready.

- `RELEASE_NPM` publishes the `sunbringer` launcher to npm using Trusted Publishing.
- `RELEASE_AUR`: the AUR package. Needs `AUR_SSH_PRIVATE_KEY`.
- `RELEASE_FINALIZE`: commit stable version bumps back to `main` (`finalize`). Needs `RELEASE_APP_ID` and `RELEASE_APP_PRIVATE_KEY`.
- `RELEASE_DISCORD`: the release announcement. Needs the Discord webhook secrets.
- `MOBILE_RELEASE`: optional legacy/store mobile workflows (EAS preview and production, Google Play APK mirror, showcase screenshots). Those workflows still target Blacksmith runners and a Blacksmith sticky disk; move them to runners this repository has before turning the variable on.

Without Apple credentials, the macOS CLI is signed ad hoc and skips notarization. Without Azure credentials, the Windows CLI ships unsigned. Desktop signing is also optional on both platforms. With no Android keystore secrets, the APK uses debug signing. Switching to a release keystore later requires users to uninstall and reinstall. Partial Android secret configuration fails the build.

## Update feed

The desktop updater takes the higher version from GitHub's `releases.atom` and the `update-feed` release's `nightly.json`. It can also scan the GitHub API if Atom has no nightly. **Never delete the `update-feed` release.**

- **Retrying a release.** Once a higher nightly ships, start a fresh run on `main`. Retrying an older run can use an old workflow that predates the rollback check.
- **Pointer failure.** Each successful nightly run verifies and repairs `nightly.json` against the highest published nightly version and checks it at the public download URL. If verification fails, check the download and the GitHub release assets, then rerun `update_feed` or trigger the next nightly (next push to `main` or manual `channel=nightly`).
- **Atom warning.** Older installs rely on the first nightly among GitHub's ten most recent tags. GitHub can lag just after publication. If the warning persists, inspect the tags in the job log. Only remove confirmed stray tags. Converting a release to a draft leaves its tag in place.
- **To pull a bad nightly**, delete its release and tag, then run `gh release delete-asset update-feed nightly.json` so installs fall back until `update_feed` or the next nightly rewrites it. If the launcher was published to npm, move its `nightly` dist-tag back with `npm dist-tag add sunbringer@<last-good> nightly`.

## Mobile releases

- **Android GitHub Release APK (`release.yml`):** Alongside desktop builds, the `mobile_android` job in `.github/workflows/release.yml` builds the universal ARM production APK (`com.sunbringer.app`, no EAS or Google Play required) and publishes `Sunbringer-<version>-android.apk` (plus its `SHA256SUMS` entry) directly to GitHub Release Assets across `stable`, `nightly`, and `preview` draft releases. Android `versionCode` is computed monotonically from the release version and run number (`X.Y.Z-nightly.*` < `X.Y.Z` stable < `X.Y.(Z+1)-nightly.*`); `minor` and `patch` must stay at or below `99` (bump `minor` after `X.Y.99`).
- **Legacy/store mobile workflows (`MOBILE_RELEASE`):** `.github/workflows/mobile-android-apk.yml` (Google Play Alpha mirror) and the EAS workflows (`mobile-eas-*.yml`) remain optional legacy/store workflows gated behind `MOBILE_RELEASE=true`; GitHub Release APKs come directly from `release.yml`, not Play mirroring. When `MOBILE_RELEASE` is enabled for iOS TestFlight / App Store, merges to `main` publish compatible OTAs and build TestFlight prereleases (`testflight` profile at `3.0.0`); to cut an App Store build, dispatch **Mobile EAS Production** (`mode=build`, `profile=production`, `platform=ios`, explicit version), advancing `build.testflight.env.SUNBRINGER_MOBILE_VERSION` in `apps/mobile/eas.json` to the next unreleased major before shipping `3.0.0`.

## Windows payload topology and update validation

Windows packages the bundled server in `resources/server.asar`, with native modules and large web assets in `server.asar.unpacked` (updates reuse the assets when they did not change), and embeds the matching-architecture Linux CLI archive as `resources/wsl-runtime.tar.gz` + SHA-256 sidecar (passed via `--wsl-runtime`). Avoid whole-package smart unpacking (keeps unpacked file counts and NSIS differential blockmaps bounded). `scripts/build-desktop-artifact.ts` enforces all structural, native-load, and WSL archive checks at build time.

## One-time credentials setup

### npm OIDC trusted publishing

Configure `sunbringer` on npm with GitHub Actions Trusted Publishing for `.github/workflows/release.yml` (the workflow publishes only the `sunbringer` launcher tarball via `npm publish --provenance`). Set the publisher's environment to `production`, which `publish_cli` declares.

### Apple signing and notarization (macOS)

- **Secrets:** `CSC_LINK` (base64 `.p12`), `CSC_KEY_PASSWORD`, `APPLE_API_KEY` (raw `.p8`), `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`, `MACOS_PROVISIONING_PROFILE` (base64 profile for `com.sunbringer.app`).
- **Variables:** `APPLE_TEAM_ID`.
- The packager only enables passkey entitlements (`keychain-access-groups`, `com.apple.developer.web-browser.public-key-credential`) present in the provisioning profile; regenerate and re-upload `MACOS_PROVISIONING_PROFILE` after Apple approves managed capabilities.

### Azure Trusted Signing (Windows)

Set secrets `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`, `AZURE_TRUSTED_SIGNING_ENDPOINT`, `AZURE_TRUSTED_SIGNING_ACCOUNT_NAME`, `AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME`, and `AZURE_TRUSTED_SIGNING_PUBLISHER_NAME` with an Entra service principal granted Trusted Signing permissions.

### Android APK signing

- **Secrets:** `ANDROID_KEYSTORE_BASE64` (base64-encoded PKCS12/JKS keystore), `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD` (for PKCS12 keystores created with the command below, `ANDROID_KEY_PASSWORD` must equal `ANDROID_KEYSTORE_PASSWORD`).
- Generate a release keystore and encode it for `ANDROID_KEYSTORE_BASE64`:

  ```bash
  keytool -genkeypair -v -storetype PKCS12 -keystore sunbringer-release.keystore -alias sunbringer -keyalg RSA -keysize 2048 -validity 10000
  base64 < sunbringer-release.keystore | tr -d '\n'
  ```

- Back up the keystore and passwords safely offline—Android requires matching signing certificates across updates, so changing or losing the keystore breaks in-place upgrades and forces users to uninstall and reinstall.

## Ongoing stable release checklist

1. Verify the latest nightly with a desktop launch, Android APK install, remote server update and database migration smoke test. If npm publishing is enabled, also run `npm view sunbringer@<version> version`.
2. Dispatch **Release** on `main` with `channel=stable` (leave `version` blank unless overriding the nightly's base version).
3. Confirm `Resolve release commit` matches the verified nightly, then verify `release` succeeds and `publish_cli` succeeds when enabled.
4. Smoke-test the published artifacts.
