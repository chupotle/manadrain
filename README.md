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
