# ManaDrain

Offline-first Magic: The Gathering bulk-pile scanner, `<16 ms` local card lookup, and multi-commander EDHREC triage engine.

## Workspace Layout

- `packages/core` (`@manadrain/core`): Pure TypeScript shared domain types, SQLite DDL/PRAGMAs, FTS5 query sanitizer, EDHREC slugger/client, multi-signal flagging engine, OCR matching, and CSV parsers. Zero React Native or Node native dependencies.
- `packages/catalog-builder` (`@manadrain/catalog-builder`): Node 22 streaming ETL that builds compressed daily `catalog-v{N}.sqlite.gz` snapshots and `manifest.json` from Scryfall, MTGJSON, Card Kingdom, Mana Pool, and EDHREC feeds.
- `apps/mobile`: Expo Prebuild / Dev Build mobile app (Android-first with iOS parity).

## Development Commands

```bash
pnpm install        # Install workspace dependencies and native bindings
pnpm typecheck      # Typecheck all workspace packages
pnpm test           # Run Vitest unit & integration suites
pnpm build          # Compile TypeScript packages
pnpm build:catalog  # Build a local catalog SQLite snapshot
pnpm bench:sqlite   # Run reproducible SQLite latency benchmark
```

## Automated Workflows & Releases

ManaDrain ships with four GitHub Actions workflows under `.github/workflows/`:

1. **CI (`.github/workflows/ci.yml`)** — Runs on every PR and push to `main`:
   - `pnpm typecheck`, `pnpm test`, `pnpm build`
   - Android Metro production bundle export (`expo export --platform android`)
   - Android Expo prebuild check (`expo prebuild --platform android --clean --no-install`) verifying native OCR config plugin injection.
2. **Build Daily Catalog Snapshot (`.github/workflows/build-catalog.yml`)** — Runs daily at `08:00 UTC` (and via `workflow_dispatch`):
   - Builds, verifies, size-checks (`<40 MB` compressed ceiling), and SQLite-benchmarks the daily `catalog-v{YYYYMMDD}.sqlite.gz` snapshot + `manifest.json`.
   - Publishes both an immutable `catalog-v{YYYYMMDD}` GitHub Release and updates the stable rolling **`catalog-latest`** release (`https://github.com/chupotle/manadrain/releases/download/catalog-latest/manifest.json`), which installed mobile builds sync from by default.
3. **Release Please (`.github/workflows/release-please.yml`)** — Fully automated semantic versioning & changelog generation on `main`:
   - Reads conventional commits (`feat:`, `fix:`, `feat!:`) and opens/updates a Release PR bumping the root `package.json`, `packages/core/package.json`, `packages/catalog-builder/package.json`, and `apps/mobile/package.json` in lockstep (`release-please-config.json`), alongside `CHANGELOG.md`.
   - Merging the Release PR automatically tags `vX.Y.Z`, creates the GitHub Release, and invokes `release-mobile.yml` via `workflow_call` to build and attach the Android APK/AAB + `SHA256SUMS.txt` and run the iOS Simulator check.
4. **Mobile Build & Release (`.github/workflows/release-mobile.yml`)** — Automates sideloadable Android builds and iOS compile checks:
   - **Dynamic Versioning & Monotonic Build Numbers**: `apps/mobile/app.config.ts` reads `version` from `MANADRAIN_APP_VERSION ?? apps/mobile/package.json` and derives strictly monotonic `android.versionCode` and `ios.buildNumber` from `GITHUB_RUN_NUMBER` (overridable via `ANDROID_VERSION_CODE` / `IOS_BUILD_NUMBER`) so newer CI APKs upgrade cleanly over prior installs.
   - **Rolling Preview APKs (`app-preview`)**: Every push to `main` touching `apps/mobile/**`, `packages/core/**`, `pnpm-lock.yaml`, or the workflow builds a signed, immediately sideloadable Android APK (`manadrain-preview-android.apk` + `SHA256SUMS.txt`) and updates the **`app-preview`** pre-release on GitHub Releases.
   - **Versioned Releases (`v*` tags or Release Please)**: Merging a Release Please PR (or manually pushing `git tag v0.1.0 && git push origin v0.1.0`) builds `manadrain-vX.Y.Z-android.apk` (plus `manadrain-vX.Y.Z-android.aab` when production signing secrets are configured), generates `SHA256SUMS.txt`, attaches them to the GitHub Release, and runs an unsigned macOS `xcodebuild` iOS Simulator check verifying Apple Vision OCR parity.
   - **Manual Runs (`workflow_dispatch`)**: Supports selecting `build_type` (`release` | `debug`), `publish_release`, and `run_ios_check`.

### Optional Android Release Signing Secrets

Without secrets configured, `release-mobile.yml` falls back to Android's debug keystore so published APKs are **always signed and immediately sideloadable**. To produce production-signed APKs and Google Play AAB bundles, add these four GitHub Repository Secrets:

| Secret | Description |
| --- | --- |
| `ANDROID_KEYSTORE_BASE64` | Base64-encoded `.jks` / `.keystore` file (`base64 -w0 release.keystore`) |
| `ANDROID_KEYSTORE_PASSWORD` | Keystore store password |
| `ANDROID_KEY_ALIAS` | Signing key alias inside the keystore |
| `ANDROID_KEY_PASSWORD` | Signing key password |
