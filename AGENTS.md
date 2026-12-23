# AGENTS.md

Engineering guide for AI coding agents working in `chupotle/manadrain`.

---

## 1. Workspace & Verification Commands

- **Package manager:** `pnpm@12.21.0` (`packageManager` in root `package.json`), Node.js `>= 22`.
- **`pnpm-workspace.yaml` MUST keep `nodeLinker: hoisted`** — required for Expo/Gradle native autolinking and Metro resolution. Also preserves `allowBuilds` for `better-sqlite3` and `esbuild`.
- **Core verification (run before every commit/PR):**
  ```bash
  pnpm lint && pnpm typecheck && pnpm build && pnpm test
  ```
- **Android Metro production bundle check (matches CI):**
  ```bash
  CI=1 pnpm --filter @manadrain/mobile exec expo export --platform android --output-dir dist-ci
  ```
- **Native prebuild verification (when touching `app.config.ts`, `plugins/`, or `modules/manadrain-ocr/`):**
  ```bash
  CI=1 pnpm --filter @manadrain/mobile exec expo prebuild --platform android --clean --no-install
  CI=1 pnpm --filter @manadrain/mobile exec expo prebuild --platform ios --clean --no-install
  ```
- **Cleanup:** Remove generated `apps/mobile/android/`, `apps/mobile/ios/`, `apps/mobile/dist/`, and `apps/mobile/dist-ci/` directories after local verification (they are gitignored or transient CI outputs; never commit them).
- **Catalog & benchmark commands:**
  - `pnpm build:catalog` — runs `packages/catalog-builder/src/buildSnapshot.ts`
  - `pnpm bench:sqlite -- --db <path> --iterations 1000 --fail-on-budget` — runs `scripts/bench-sqlite.ts`

---

## 2. Architecture Map

- **`packages/core` (`@manadrain/core`)**
  - Pure TypeScript with **zero runtime dependencies** (no React Native or Node native modules).
  - Uses `NodeNext` relative `.js` imports (e.g., `./types/index.js`); `apps/mobile/metro.config.js` remaps `.js` specifiers inside `.ts`/`.tsx` files so Metro resolves workspace TypeScript directly.
  - Key areas: `src/db/schema.ts` (SQLite DDL/PRAGMAs), `src/pricing.ts` (shared currency/metric/fallback helpers), `src/matching/` (`artHash.ts`, `collectorParser.ts`, `ocrNormalizer.ts`, `titleMatcher.ts`, `multiFrameVoter.ts`, `printingSelector.ts`, plus `fuzzyRanker.ts` compatibility barrel), `src/flagging/` (multi-signal engine, presets, scan state machine), `src/edhrec/`, `src/scryfall/`, `src/csv/` (ManaBox 17-col, Moxfield, MTGA).
- **`packages/catalog-builder` (`@manadrain/catalog-builder`)**
  - Streaming Node 22 ETL (`better-sqlite3`, `sharp`) ingesting Scryfall, MTGJSON, Card Kingdom, Mana Pool, and EDHREC feeds.
  - Computes 256-bit YCbCr perceptual hashes (`src/hashing/incrementalHashCache.ts`, `artHashBuilder.ts`, `fullCardHashBuilder.ts`, `seedArtHashes.ts`), orchestrates snapshot builds via `src/snapshot/` (`fileArtifacts.ts`, `statements.ts`, `passes.ts`, `buildSnapshot.ts`), and verifies output (`verifySnapshot.ts`).
- **`apps/mobile` (`@manadrain/mobile`)**
  - Expo SDK 53 (`expo ~53.0.27`, React Native `0.79.6`, React `19.0.0`, New Architecture enabled).
  - Storage: `expo-sqlite` v15 JSI synchronous API (`src/db/`, row mappers in `src/db/mappers/`).
  - Camera & Scanner: `react-native-vision-camera` v4 + `react-native-worklets-core` (`src/camera/`, pipeline stages in `src/camera/pipeline/`, rear-lens controller in `src/camera/useRearCameraController.ts`).
  - UI & Helpers: feature-grouped components in `src/components/{common,scanner,cards,collection,watchlist,settings}/` (including extracted helpers/subcomponents `settings/presetDraft.ts`, `cards/CardMarketplacePriceGrid.tsx`, `cards/CardEdhrecSections.tsx`, `watchlist/commanderPairHelpers.ts`, `watchlist/PairSlotsPanel.tsx`, `collection/csvTriageHelpers.ts`, `collection/CsvTriageInputPhase.tsx`, `collection/CsvTriageResultsPhase.tsx`), Material Design 3 tokens/schemes in `src/theme/` (with compatibility facade in `src/theme/legacy.ts`), and shared formatters/labels in `src/utils/` (plus Expo-only `src/utils/shareCsv.ts`, intentionally outside `src/utils/index.ts` so Node tests stay RN-free).
  - State: Zustand stores (`src/store/`).
  - Custom native plugins in `apps/mobile/modules/manadrain-ocr/` injected at prebuild time by `apps/mobile/plugins/withManadrainOcr.js`:
    - **Android (`android/src/main/java/com/manadrain/ocr/`):** `ManadrainOcrFrameProcessorPlugin.kt`, `OcrLineFilter.kt`, `YuvFrameImageOps.kt`, `ArtHashIndex.kt`, `CardBoundsDetector.kt`, `ManadrainCatalogIoModule.kt`, `ManadrainDiagnosticsModule.kt`, `ManadrainCrashReportActivity.kt` (isolated `:crash` process + launcher shortcut), `TombstoneProtoDecoder.kt`.
    - **iOS (`ios/`):** `ManadrainOcrFrameProcessorPlugin.swift`/`.m`, `OcrLineFilter.swift`, `YuvFrameImageOps.swift`, `ArtHashIndex.swift`, `CardBoundsDetector.swift`, `ManadrainCatalogIoModule.swift`/`.m`, `ManadrainDiagnosticsModule.swift`/`.m`.

---

## 3. Hard-Won Native & Scanner Invariants (DO NOT BREAK)

1. **Primitives-only Worklet `SharedValue`s:**
   Never store JS arrays or objects in `Worklets.createSharedValue(...)`. Passing `JsiArrayWrapper` across threads causes `FORTIFY: pthread_mutex_lock called on a destroyed mutex` (`SIGABRT`) on the `VisionCamera.video` thread. Serialize structured data (e.g., luma signatures) to primitive CSV strings.

2. **Zero blocking on the Camera2 / Frame Processor thread:**
   Never call `Tasks.await(...)` or perform blocking I/O inside `callback(frame)` in `ManadrainOcrFrameProcessorPlugin.kt` (or its Swift equivalent). Keep ML Kit / Apple Vision OCR asynchronous behind an `ocrInFlight` `AtomicBoolean` gate and a dedicated single-thread executor.

3. **Android camera safety:**
   In `apps/mobile/src/camera/cameraDevices.ts`, always filter out `front` cameras, devices with `formats: []`, and depth/ToF/IR/monochrome sensors. Clamp zoom values with a float32 epsilon so CameraX/Camera2 never throws out-of-range exceptions. Always keep `CameraErrorBoundary` and `<Camera onError={...} />` wired.

4. **Zero-Flash & dedup latch rules:**
   Never clear `dedupLatch` inside `changePrinting` or `cycleFinish` (Foil/Etched toggle) — doing so causes the currently held card to immediately re-scan and overwrite the user's manual selection. Keep `pendingRefine = pendingRefineShared.value` unconditionally (never gated on `isLatched`) so the pre-commit variant hold reliably executes `collectorOnlyPass`.

5. **0-bit-diff Perceptual Hash parity:**
   `packages/core/src/matching/artHash.ts` is the canonical 256-bit YCbCr perceptual hash specification, locked by golden vectors in `packages/core/test/artHash.test.ts`. Any change to crop ratios, resizing, YCbCr conversion, or bit packing MUST stay bit-for-bit identical across TypeScript (`artHash.ts`), Kotlin (`ArtHashIndex.kt`), and Swift (`ArtHashIndex.swift`).

6. **Catalog & EDHREC rules:**
   - Maintain the split-database architecture: immutable read-only `catalog-v{N}.db` (atomic swap on sync) + WAL-mode `user.db` (collection, watchlists, settings).
   - Never fetch EDHREC's frozen `year-1.json` endpoint; always use `year.json` (page 0) followed by `year-past2years-1..N`.
   - Keep `catalog-v{YYYYMMDD}.sqlite.gz` under the CI `< 45 MB` (`47,185,920` bytes) hard ceiling enforced in `.github/workflows/build-catalog.yml`.

7. **Material Design 3 theming:**
   Always consume color, surface, typography, and spacing tokens from `apps/mobile/src/theme/` via `useTheme()`. Never reintroduce hardcoded Tailwind slate or neon hex literals (`#0F172A`, `#1E293B`, `#38BDF8`, etc.) in components or screens.

8. **Git & CI hygiene:**
   - `main` is protected: all changes go through Pull Requests, and the `Typecheck, Test & Build` check (`.github/workflows/ci.yml`) is required.
   - Use **Conventional Commits** (`feat:`, `fix:`, `perf:`, `docs:`, `chore:`) so Release Please computes SemVer bumps and `CHANGELOG.md` entries accurately.
   - To build a sideloadable Android preview APK from a feature branch without merging to `main`, trigger `workflow_dispatch` on `.github/workflows/release-mobile.yml` against your branch.
