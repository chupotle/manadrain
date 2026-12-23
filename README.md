<div align="center">
  <img src="apps/mobile/assets/brand/manadrain-icon.svg" alt="ManaDrain icon" width="96" />

  # ManaDrain

  **Ultra-fast offline Magic: The Gathering card scanner & bulk triage app combining TCG market pricing, global EDHREC playrate, and multi-commander watchlist synergy.**

  [![CI](https://github.com/chupotle/manadrain/actions/workflows/ci.yml/badge.svg)](https://github.com/chupotle/manadrain/actions/workflows/ci.yml)
  [![Daily Catalog](https://github.com/chupotle/manadrain/actions/workflows/build-catalog.yml/badge.svg)](https://github.com/chupotle/manadrain/actions/workflows/build-catalog.yml)
  [![Latest Release](https://img.shields.io/github/v/release/chupotle/manadrain?sort=semver)](https://github.com/chupotle/manadrain/releases/latest)
</div>

---

## Key Features

- **Hybrid `< 2 ms` Offline Card Recognition:** 256-bit YCbCr Full-Card and Art-Crop perceptual hash matcher covering all 114k+ printings at 0°/90°/180°/270° with background-agnostic Sobel edge bounds and white-chute BFS, paired with `640px` ML Kit (Android) / Apple Vision (iOS) OCR and Zero-Flash Variant Confirmation fallback.
- **Multi-Signal Bulk Triage:** Evaluates TCGplayer, Card Kingdom, Cardmarket, and Mana Pool pricing alongside global EDHREC rank/inclusion % and multi-commander watchlist inclusion & synergy, with 3 configurable triage presets, warm per-tier value payout sound cues, and a toggleable bulk scan sound/haptics suite.
- **Offline-First Split SQLite Catalog:** Syncs compressed daily catalog snapshots (`catalog-v{YYYYMMDD}.sqlite.gz`) into a read-only SQLite database separate from local WAL user data, with SHA-256 and `built_at` verification to skip redundant downloads, resilient local re-attach, and automatic Live Scryfall fallback for brand-new or uncached cards.
- **Material Design 3 UI:** Full `Dark | Light | System | Material You` theming, including native Android 12+ dynamic wallpaper color palettes.
- **Collection Management & Interop:** Organize scanned cards into binders/boxes, import or export ManaBox (17-column), Moxfield, TCGplayer, and MTGA CSV/decklist formats, and jump directly from card details to Scryfall, EDHREC, TCGplayer, Card Kingdom, Cardmarket, and Mana Pool with bespoke marketplace icons.
- **Built-In Crash & Diagnostics Tooling:** Captures JS errors, native crashes, and Android 11+ decoded Tombstone Protobuf stack traces, accessible in-app or via an isolated `:crash` home-screen shortcut even if the main process fails to boot.

## Monorepo Structure

| Path | Package / Role |
| --- | --- |
| [`packages/core`](packages/core) | `@manadrain/core` — Zero-dependency TypeScript domain types, SQLite DDL/PRAGMAs, FTS5 sanitizer, canonical 256-bit YCbCr perceptual hash spec, fuzzy/collector ranker, EDHREC client, triage engine, and CSV parsers. |
| [`packages/catalog-builder`](packages/catalog-builder) | `@manadrain/catalog-builder` — Node 22 streaming ETL that ingests Scryfall, MTGJSON, Card Kingdom, Mana Pool, and EDHREC feeds plus `sharp` perceptual hashes to emit `catalog-v{YYYYMMDD}.sqlite.gz` and `manifest.json`. |
| [`apps/mobile`](apps/mobile) | `@manadrain/mobile` — Expo SDK 53 / React Native mobile app (Android-first with iOS parity) with VisionCamera v4, `expo-sqlite` v15 JSI sync, and custom native OCR/diagnostics plugins (`modules/manadrain-ocr/`). |
| [`.github/workflows`](.github/workflows) | CI (`ci.yml`), daily catalog builds (`build-catalog.yml`), perceptual hash cache seeding (`seed-art-hashes.yml`), Release Please (`release-please.yml`), and Android/iOS builds (`release-mobile.yml`). |

## Getting Started

Requires **Node.js `>= 22`** and **pnpm `>= 10`** (workspace pinned to `pnpm@12.21.0`).

```bash
# Install workspace dependencies and native bindings
pnpm install

# Typecheck, build, and run all unit & contract tests
pnpm typecheck
pnpm build
pnpm test
```

### Building a Local Catalog Snapshot

```bash
# Build a local SQLite catalog snapshot and manifest.json
pnpm build:catalog

# Benchmark read-only SQLite lookup latency against a built catalog
pnpm bench:sqlite -- --db ./catalog-out/catalog-vYYYYMMDD.db --iterations 1000 --fail-on-budget
```

### Running the Mobile App

```bash
# Generate native Android / iOS projects with custom OCR & diagnostics plugins
pnpm --filter @manadrain/mobile expo:prebuild

# Start Metro for Expo Dev Client
pnpm --filter @manadrain/mobile start

# Build & launch on a connected device or emulator
pnpm --filter @manadrain/mobile android
pnpm --filter @manadrain/mobile ios
```

## Versioning & Releases

- **Semantic Versioning (`release-please.yml`):** Conventional Commits (`feat:`, `fix:`, `perf:`, `docs:`, `chore:`) on `main` drive Release Please, which maintains the release PR, updates `CHANGELOG.md`, and bumps `package.json`, `packages/core/package.json`, `packages/catalog-builder/package.json`, and `apps/mobile/package.json` in lockstep. Merging the release PR cuts a `vX.Y.Z` tag and builds release APKs (all ABIs), optional AABs, `SHA256SUMS.txt`, and an iOS Simulator compile check.
- **Rolling Preview APKs (`app-preview`):** Pushes to `main` touching mobile/core/lockfile paths build a signed, sideloadable `arm64-v8a` APK (`manadrain-preview-android.apk`) and publish it to the rolling [`app-preview`](https://github.com/chupotle/manadrain/releases/tag/app-preview) pre-release. Branch preview APKs can also be triggered on demand via `workflow_dispatch` on `release-mobile.yml`.
- **Daily Catalog Snapshots (`catalog-v{YYYYMMDD}`):** `build-catalog.yml` runs daily at `08:00 UTC`, verifies schema and `< 45 MB` compressed size, benchmarks SQLite latency, and publishes both an immutable `catalog-v{YYYYMMDD}` release and the rolling [`catalog-latest`](https://github.com/chupotle/manadrain/releases/tag/catalog-latest) manifest used by installed apps.

### Optional Android Release Signing Secrets

Without signing secrets configured, `release-mobile.yml` signs APKs with Android's debug keystore so they remain immediately sideloadable. To enable production signing and Play Store `.aab` bundles, configure these repository secrets:

| Secret | Purpose |
| --- | --- |
| `ANDROID_KEYSTORE_BASE64` | Base64-encoded `.jks` / `.keystore` (`base64 -w0 release.keystore`) |
| `ANDROID_KEYSTORE_PASSWORD` | Keystore password |
| `ANDROID_KEY_ALIAS` | Key alias inside the keystore |
| `ANDROID_KEY_PASSWORD` | Key password |
