# Contributing to Map View (Hardened)

Thank you for contributing to **Map View (Hardened)** (`abossenbroek-map-view`). This guide defines the changelog, versioning, code-quality, and verification requirements enforced on every Pull Request.

---

## 1. Changelog & Versioning Policy (Mandatory)

**Never merge a user-facing change or version bump without updating [`CHANGELOG.md`](./CHANGELOG.md).**

### What to update in every PR

- **Feature / bug-fix PRs that bump the plugin version (recommended for releases):**
    1. Bump `"version"` identically in both `manifest.json` and `package.json` (SemVer `MAJOR.MINOR.PATCH`).
    2. Add a matching `## X.Y.Z — YYYY-MM-DD` section at the top of `CHANGELOG.md` (below an optional `## Unreleased` section) with clear user-facing bullet entries grouped under `### Added`, `### Improved`, `### Fixed`, or `### Breaking Changes`.
    3. Reference the PR number (e.g., `([#14](https://github.com/abossenbroek/obsidian-map-view/pull/14))`).
- **Intermediate PRs that do not bump the version yet:**
    - Add concise bullet entries under `## Unreleased` at the top of `CHANGELOG.md` so nothing is forgotten when cutting the next release.
- **Pure internal docs / test / CI PRs** that do not touch `src/`, `styles.css`, `manifest.json`, or `package.json` do not require a `CHANGELOG.md` entry.

### Automated Enforcement

The changelog rule is enforced automatically in three places:

1. **Local pre-commit hook (`lefthook.yml`)**: runs `npm run changelog-check` whenever `manifest.json`, `package.json`, or `CHANGELOG.md` is staged.
2. **Pull Request & Release CI (`npm run doc-lint`)**: `npm run doc-lint` runs both `scripts/check-docs.ts` and `scripts/check-changelog.ts` in both `.github/workflows/stylecheck.yml` and `.github/workflows/release.yml` to verify:
    - `manifest.json` and `package.json` declare identical valid SemVer versions;
    - `CHANGELOG.md` has a unique top released `## <version>` section (with optional `## Unreleased` strictly above it) and at least one non-empty bullet entry.
3. **Local PR diff check before opening a PR**: run `npx --no-install oxnode scripts/check-changelog.ts --base-ref origin/master` to confirm that any branch modifying `src/`, `styles.css`, `manifest.json`, or `package.json` also updates `CHANGELOG.md`.

### Cutting a Release

1. Move any `## Unreleased` bullets into `## X.Y.Z — YYYY-MM-DD` at the top of `CHANGELOG.md`.
2. Set `"version": "X.Y.Z"` in both `manifest.json` and `package.json`.
3. Merge the PR to `master` with all CI checks green.
4. Tag `master` with `git tag X.Y.Z && git push origin X.Y.Z` to trigger `.github/workflows/release.yml`.

---

## 2. Engineering & Architecture Standards

- **Pure-WebGL2 Rendering:** All map markers, clusters, labels, hatches, and GeoJSON geometries render through the MapLibre GL WebGL2 pipeline (`src/engine/`, `src/icons/spriteAtlas.ts`). Do not introduce Leaflet dependencies or DOM-per-marker overlays.
- **Strict TypeScript & Oxc Tooling:**
    - New/modernized modules and **all** scripts in `scripts/*.ts` must pass `tsconfig.strict.json` (`npm run typecheck`, zero `any`, zero `@ts-ignore`/`@ts-nocheck`).
    - All automation, CI, and benchmark scripts must be written in strict TypeScript (`scripts/*.ts`) and executed with `oxnode` — never `.mjs`.
    - Formatting and linting use Oxc (`npm run format`, `npm run stylecheck`, `npm run oxlint`) plus Obsidian ESLint (`npm run lint:obsidian`).
- **Behavioral TSDoc (`npm run doc-lint`):** Every exported symbol, module, and helper in doc-linted files must carry clear behavioral TSDoc comments.
- **iOS WebKit Compatibility (`npm run ios-check`):** Production bundles (`dist/main.js`) must contain zero regex lookbehinds and pass both Node `vm` and JavaScriptCore (`jsc`) syntax checks.

---

## 3. Local Verification Checklist Before Opening a PR

Run the full verification suite locally before pushing:

```bash
npm run format
npm run stylecheck
npm run typecheck
npm run doc-lint
npm run changelog-check
npm run lint
npm test
npm run build
npm run ios-check
```

When changing WebGL rendering, hover interactions, or emoji/sprite geometry, also run the real Headless Chrome WebGL2 simulations:

```bash
npm run simulate:hover
npm run simulate:emoji
```

---

## 4. Pull Request Expectations

- Fill out [`.github/PULL_REQUEST_TEMPLATE.md`](./.github/PULL_REQUEST_TEMPLATE.md) completely, including the changelog checkbox.
- Include deterministic unit/fuzz tests (`tests/`) for every new feature or bug fix.
- Confirm all GitHub Actions CI checks pass green with zero merge conflicts before merging.
