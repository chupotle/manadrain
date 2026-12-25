# Changelog

## [0.6.1](https://github.com/chupotle/manadrain/compare/v0.6.0...v0.6.1) (2026-12-25)


### Bug Fixes

* **audio:** remove post-LPF tanh distortion, shorten high-value cues, and add 2-voice value polyphony ([#43](https://github.com/chupotle/manadrain/issues/43)) ([1e39d4f](https://github.com/chupotle/manadrain/commit/1e39d4fcc2b57b94ca5fe14fc43c18e63ae4d57c))
* replace expo-audio scanner cues with native SoundPool/AVAudioPlayer pool ([#47](https://github.com/chupotle/manadrain/issues/47)) ([662b73d](https://github.com/chupotle/manadrain/commit/662b73da0c6817c370b2fab65d2c67b57c757219))
* support alt/flavor-name cards and harden scanner accuracy & latch UX ([#46](https://github.com/chupotle/manadrain/issues/46)) ([cfb5bdb](https://github.com/chupotle/manadrain/commit/cfb5bdb6b47ff516f84aae7f98cede4da53aeb4f))

## [0.6.0](https://github.com/chupotle/manadrain/compare/v0.5.1...v0.6.0) (2026-12-23)


### Features

* **audio:** warm payout sound cues, bulk scan sound toggle, and remove combo override ([#37](https://github.com/chupotle/manadrain/issues/37)) ([f096700](https://github.com/chupotle/manadrain/commit/f0967000f967f57a68fd84d42ebc695586e2f089))
* **mobile:** add force catalog re-download action, dynamic app version UAs, and README updates ([#42](https://github.com/chupotle/manadrain/issues/42)) ([3f0e888](https://github.com/chupotle/manadrain/commit/3f0e88827ab07c420b2cfe048293f472540350f3))
* **mobile:** full-tab touch targets and Moxfield/TCGplayer list exports ([#39](https://github.com/chupotle/manadrain/issues/39)) ([e81a160](https://github.com/chupotle/manadrain/commit/e81a16060e59c75da7bc8f176be4e000c4bc342f))
* **scanner:** progressive MIH, C++17 SIMD core, decoupled visual matching, trigram recall, and O(1) persistence ([#33](https://github.com/chupotle/manadrain/issues/33)) ([30a991b](https://github.com/chupotle/manadrain/commit/30a991b392cb213a5f3da3dca949a61adeb7c317))


### Bug Fixes

* **audio:** unify G-major value sound family and soften EDH staple cue ([#38](https://github.com/chupotle/manadrain/issues/38)) ([c3bcb79](https://github.com/chupotle/manadrain/commit/c3bcb795ed7013bb1f16e8afed70b18943d927d4))
* **mobile:** fix Scryfall card art loading, add store links, and polish card detail screen ([#40](https://github.com/chupotle/manadrain/issues/40)) ([3a56394](https://github.com/chupotle/manadrain/commit/3a56394e3bd69a63c5ebd4b02e8e80cbddb0ed69))
* **mobile:** skip redownloading offline catalog when local DB matches remote ([#41](https://github.com/chupotle/manadrain/issues/41)) ([052878a](https://github.com/chupotle/manadrain/commit/052878a7410a768cdb5708df3b8f5dfdede1844a))

## [0.5.1](https://github.com/chupotle/manadrain/compare/v0.5.0...v0.5.1) (2026-12-23)


### Bug Fixes

* **mobile:** fix active tab pill border radius on Android Fabric and unify M3 nav bar ([#31](https://github.com/chupotle/manadrain/issues/31)) ([c39e369](https://github.com/chupotle/manadrain/commit/c39e3691fc247ac483a3915ffd367b09397c5552))

## [0.5.0](https://github.com/chupotle/manadrain/compare/v0.4.0...v0.5.0) (2026-12-23)


### Features

* background-agnostic card edge bounds + full-card 256-bit YCbCr perceptual hash ([#29](https://github.com/chupotle/manadrain/issues/29)) ([d64ac63](https://github.com/chupotle/manadrain/commit/d64ac6336561356ff7f3acfc7037e96fddfccc15))
* **mobile:** Material Design 3 theme system, Dark/Light/System/Material You modes, and UI overhaul ([#26](https://github.com/chupotle/manadrain/issues/26)) ([455eb23](https://github.com/chupotle/manadrain/commit/455eb231727e94c541c309684ff96d3c6d88c30b))

## [0.4.0](https://github.com/chupotle/manadrain/compare/v0.3.0...v0.4.0) (2026-12-23)


### Features

* 256-bit YCbCr perceptual art-hash scanner + hybrid pipeline & collector-refinement fix ([#25](https://github.com/chupotle/manadrain/issues/25)) ([c4b9558](https://github.com/chupotle/manadrain/commit/c4b955838186605941ca343d27abfaac291b624a))


### Performance Improvements

* **mobile:** decouple fast title-first OCR from collector refinement and tune 24fps frame gating ([#23](https://github.com/chupotle/manadrain/issues/23)) ([1bd56db](https://github.com/chupotle/manadrain/commit/1bd56db4a825dad5d6092c4aa3b9306fdbe143d0))

## [0.3.0](https://github.com/chupotle/manadrain/compare/v0.2.3...v0.3.0) (2026-12-23)


### Features

* **mobile:** add crash & diagnostics log capture, viewer, Downloads export, and isolated recovery activity ([#18](https://github.com/chupotle/manadrain/issues/18)) ([bac7cc8](https://github.com/chupotle/manadrain/commit/bac7cc8d07b9c6325e9c5f4f2820054f89e702d7))
* **mobile:** add Optical Aperture Vortex brand icon, splash screen, and in-app surfaces ([#16](https://github.com/chupotle/manadrain/issues/16)) ([5e30f61](https://github.com/chupotle/manadrain/commit/5e30f61fc86eb5ace4fd41278866747ec0c031f0))
* **mobile:** keep device screen awake while scanner tab is active ([#22](https://github.com/chupotle/manadrain/issues/22)) ([c9cb552](https://github.com/chupotle/manadrain/commit/c9cb552f48183fbf046d3c9d1233de01a978b2b8))
* **mobile:** support multi-select batch add in Watchlist Add Commander modal ([#17](https://github.com/chupotle/manadrain/issues/17)) ([6d80870](https://github.com/chupotle/manadrain/commit/6d80870990658c02d2b3bfdb2b85412f510f396b))
* **mobile:** support switching rear lenses on Android logical multi-cam via zoom presets ([#14](https://github.com/chupotle/manadrain/issues/14)) ([8518473](https://github.com/chupotle/manadrain/commit/8518473a98f777285732003a46eea45b4e7bb6e7))


### Bug Fixes

* **mobile:** decode Android Tombstone protobufs and sanitize NUL/control bytes in diagnostics ([#19](https://github.com/chupotle/manadrain/issues/19)) ([d4a2d66](https://github.com/chupotle/manadrain/commit/d4a2d663badabbd9832004cb936baf6203e3f394))
* **mobile:** eliminate SharedValue array JsiArrayWrapper SIGABRT in VisionCamera worklet ([#21](https://github.com/chupotle/manadrain/issues/21)) ([d244dd8](https://github.com/chupotle/manadrain/commit/d244dd8d5cd35128e37bbffeb0b1931e55e7510f))
* **mobile:** fix HUD overlap, prefer regular printing fallback, and improve extended-art/collector OCR ([#12](https://github.com/chupotle/manadrain/issues/12)) ([b98c2bd](https://github.com/chupotle/manadrain/commit/b98c2bd660a8e33ad9868ffac708f926210f198e))
* **mobile:** harden rear camera cycling against crashes, prefer locked physical lenses, and center Scan tab ([#15](https://github.com/chupotle/manadrain/issues/15)) ([fe68455](https://github.com/chupotle/manadrain/commit/fe684550d8ca58bc886ed0f393c05dc405ab3f02))

## [0.2.3](https://github.com/chupotle/manadrain/compare/v0.2.2...v0.2.3) (2026-12-22)


### Bug Fixes

* **mobile:** switch to full-card async OCR with bounding-box line extraction ([#10](https://github.com/chupotle/manadrain/issues/10)) ([13c4936](https://github.com/chupotle/manadrain/commit/13c49365016c1b1a8d7af596e40c59d9bb5b0b7d))

## [0.2.2](https://github.com/chupotle/manadrain/compare/v0.2.1...v0.2.2) (2026-12-22)


### Bug Fixes

* **mobile:** non-blocking async OCR, light-bg card detection, and zero-tap stack scanning ([#8](https://github.com/chupotle/manadrain/issues/8)) ([99edf57](https://github.com/chupotle/manadrain/commit/99edf5713d898fcf9b749bf9f8df95a691ac7d0c))

## [0.2.1](https://github.com/chupotle/manadrain/compare/v0.2.0...v0.2.1) (2026-12-22)


### Bug Fixes

* **ci:** detect workflow_call via inputs.release_tag and fix Xcode 26 fmt consteval ([a87bca4](https://github.com/chupotle/manadrain/commit/a87bca409ff660e2ec60315efc77d72eff900f6f))
* **ci:** detect workflow_call via inputs.release_tag and fix Xcode 26 fmt consteval in iOS check ([4b4f84b](https://github.com/chupotle/manadrain/commit/4b4f84b0319bec424f3989fee774399062a17a8e))
* **mobile:** eliminate camera lag, prevent duplicate scans, and add camera selector ([25b7ef5](https://github.com/chupotle/manadrain/commit/25b7ef5787271321833a38b2ad52c0b26acf5d66))
* **mobile:** eliminate camera lag, prevent duplicate scans, and add camera selector ([9a00d9b](https://github.com/chupotle/manadrain/commit/9a00d9bced1784f2e0428c717295822e2a5a2eba))

## [0.2.0](https://github.com/chupotle/manadrain/compare/v0.1.0...v0.2.0) (2026-12-22)


### Features

* **m0:** foundation monorepo, core engine, and catalog ETL pipeline ([705229a](https://github.com/chupotle/manadrain/commit/705229af295bd0c471b335ba51a55339cae1e0d8))
* ManaDrain v0 — offline MTG bulk scanner, EDHREC watchlist & automated releases ([6fd4c8c](https://github.com/chupotle/manadrain/commit/6fd4c8c46f7adab26e81b2b6ba14c8fd50285ce7))
* **mobile:** add Offline/Live lookup mode toggle with automatic Scryfall fallback ([c774220](https://github.com/chupotle/manadrain/commit/c7742206a6f228afcb69f1411025bad31d35e136))
* **mobile:** add Offline/Live lookup mode toggle with automatic Scryfall fallback ([88cabea](https://github.com/chupotle/manadrain/commit/88cabeaec84f2f4c81e07b41d20a4cf9b39871e9))
* **mobile:** offline lookup, watchlist, CSV triage, and native camera OCR scanner ([5a0da3d](https://github.com/chupotle/manadrain/commit/5a0da3dcba0455b67398a926d304960f4b759ce1))
* **mobile:** streaming auto-download catalog sync with skip option ([001064f](https://github.com/chupotle/manadrain/commit/001064f65522723998b489bd0ec18c5e42af6ecf))
* **mobile:** streaming auto-download catalog sync with skip option ([34c844d](https://github.com/chupotle/manadrain/commit/34c844dbc1da4c2d474aeceabdfc2af7cd48e77d))


### Bug Fixes

* **ci:** build workspace packages before running tests ([d41ab8e](https://github.com/chupotle/manadrain/commit/d41ab8e4910a879897cf68ee3850c780085fe3cd))
* **ci:** configure nodeLinker hoisted in pnpm-workspace.yaml for Android autolinking ([0349ea8](https://github.com/chupotle/manadrain/commit/0349ea80d8bceb3fe032e9eddbdda72224f266da))
