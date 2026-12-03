# Cshell web third-party dependencies

Original Cshell UI material is covered by the root MIT license. Dependencies keep their own licenses; a technical rewrite is not legal clearance. The authoritative versioned release inventory is generated from installed production dependencies, not this narrative file or a direct-only license checker.

## Production inventory and notices

Direct runtime roots are `vue`, `vue-router`, `pinia`, `vue-i18n`, and `qrcode`. The verified 2026-11-24 installed closure contains **60 packages** (direct + transitive + required peers) and **31 distinct notice texts**. Dev/test-only roots, optional peer-only tooling (such as TypeScript), and unrelated pnpm store entries are excluded. Production-only metadata can still include packages whose code is tree-shaken; keeping their notices is conservative.

Run from the repository root:

```sh
pnpm --dir web install --frozen-lockfile
pnpm --dir web run build
node scripts/release-licenses.mjs npm
node scripts/release-artifacts.mjs package
node scripts/release-artifacts.mjs check
```

`web/dist/legal/npm/inventory.json` records exact names, versions, dependency edges, declared license expressions, metadata hashes, lockfile hash, and each published notice path/hash. `THIRD_PARTY_NOTICES.txt` concatenates the verbatim notices; `texts/` retains content-addressed copies. Generated notices are distributable alongside the minified code. Unknown expressions, absent texts and unresolved required dependency paths fail closed.

The archive for `@vue/devtools-api@6.6.4` declares MIT but omits its LICENSE. Its exact-version repository license is vendored in `docs/licenses/`, with source URL and Git blob/SHA-256 evidence; the generator checks the hash. No author/copyright was guessed.

Build/test tooling (Vite, TypeScript, ESLint, Vitest, test-utils, jsdom, Playwright and their tooling dependencies) is not shipped in the runtime closure. It remains governed by its own published licenses when distributing tooling/source installations.

## Self-hosted typefaces

Cshell bundles the following unmodified WOFF2 subsets from pinned Fontsource archives. These are vendored assets, not additional npm runtime dependencies. Each redistributes the package's complete copyright and SIL Open Font License 1.1 notice in `web/dist/legal/fonts/`.

| Typeface | Pinned source | Included files | Notice |
| --- | --- | --- | --- |
| IBM Plex Sans | [`@fontsource-variable/ibm-plex-sans@5.3.0`](https://www.npmjs.com/package/@fontsource-variable/ibm-plex-sans/v/5.3.0) | Latin and Cyrillic upright variable weight | [`ibm-plex-sans-OFL.txt`](../public/legal/fonts/ibm-plex-sans-OFL.txt) |
| IBM Plex Mono | [`@fontsource/ibm-plex-mono@5.3.0`](https://www.npmjs.com/package/@fontsource/ibm-plex-mono/v/5.3.0) | Latin and Cyrillic upright 400 and 500 | [`ibm-plex-mono-OFL.txt`](../public/legal/fonts/ibm-plex-mono-OFL.txt) |
| Newsreader | [`@fontsource-variable/newsreader@5.3.0`](https://www.npmjs.com/package/@fontsource-variable/newsreader/v/5.3.0) | Latin upright variable weight | [`newsreader-OFL.txt`](../public/legal/fonts/newsreader-OFL.txt) |

The web artifact gate and the exported image gate both require all three OFL files above to exist as non-empty regular files under `web/dist/legal/fonts/`; a missing, empty, or non-regular file fails the release. Fonts load from the Cshell origin. Chinese text uses local script-appropriate sans and serif fallbacks; Russian headings use a local Cyrillic serif.

## Brand asset

`public/2shell.jpeg` is Cshell branding. Donz confirmed original ownership or sufficient rights on 2026-11-23. This is owner confirmation only, not an independent legal clearance. See `docs/provenance.md` for historical material and configuration ancestry caveats.
