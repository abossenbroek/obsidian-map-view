## Summary

<!-- Briefly describe what changed and why. -->

## Changelog & Versioning

- [ ] Updated [`CHANGELOG.md`](https://github.com/abossenbroek/obsidian-map-view/blob/master/CHANGELOG.md) under the active version heading (`## X.Y.Z — YYYY-MM-DD`) or `## Unreleased` (required for any change touching `src/`, `styles.css`, `manifest.json`, or `package.json`; see [`CONTRIBUTING.md`](https://github.com/abossenbroek/obsidian-map-view/blob/master/CONTRIBUTING.md)).
- [ ] If bumping the plugin version, updated `"version"` identically in both `manifest.json` and `package.json`.

## Verification Checklist

- [ ] `npm run stylecheck` & `npm run lint` (`oxlint` + `lint:obsidian`)
- [ ] `npm run typecheck` (including `tsconfig.strict.json`)
- [ ] `npm run doc-lint` (includes `changelog-check`) & `npx --no-install oxnode scripts/check-changelog.ts --base-ref origin/master`
- [ ] `npm test` (added/updated deterministic unit or fuzz tests)
- [ ] `npm run build` & `npm run ios-check` (zero regex lookbehinds, `vm=ok`, `jsc=ok`)
- [ ] Ran relevant Headless Chrome WebGL2 simulation (`npm run simulate:hover` / `npm run simulate:emoji`) if touching rendering, sprites, or interaction logic
