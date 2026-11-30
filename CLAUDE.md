# CLAUDE.md — Certiorari

Agent orientation for this repo. Read this first; see [README.md](README.md) for user-facing docs.

## What this is

A small **Windows-only Electron browser** whose sole purpose is to let a user pick
**exactly which client certificate** to present for a site (mutual TLS), then browse
with it. It exists because the user has ~50 client certs for the same site that are
named near-identically in the native Windows/Firefox picker — impossible to tell apart.
Typical usage: spin it up, view a few pages with a chosen cert, close it.

Platform is **Windows only** by design: it reads the Windows cert store via PowerShell,
uses DPAPI for secrets, and ships as a Windows exe.

## Stack

- **Electron 42** (main + preload + renderer), no bundler — renderer loads plain
  `.js`/`.css` via `loadFile`.
- **liquidjs** (the only production dependency) — templating DSL for cert labels.
- **electron-builder** — portable exe + NSIS installer.
- Zero native modules. Cert enumeration shells out to `powershell.exe`.

## Run / build / test

```sh
npm start            # run from a TERMINAL (main-process console.log only shows there)
npm test             # node:test suite in test/ — pure-Node, no Electron needed
npm run certs        # standalone dump of the Personal cert store (no Electron)
npm run dist         # portable + NSIS installer  → dist/  (run on NATIVE Windows, not WSL)
npm run pack         # unpacked app only (fast packaging sanity check)
```

Tests live in `test/*.test.js` and run on the built-in **node:test** runner (`npm test`,
no deps). They cover only the **Electron-free surface**: `deriveCertLabel`, `parseDN`/
`parseDNPairs`, `findCertInList`, `sha1ThumbprintFromPem`, `normalizeSerial`,
`resolveWithRules`, `preview`, `issuerMatches`, `buildContext`, `canonicalizeUrl`.
Anything touching `app.getPath` (`resolveLabel`, the mappings-store CRUD, secrets) needs
the Electron runtime and is exercised manually, not unit-tested.

## CI & releases (.github/workflows)

- **ci.yml** — on PRs to master/main: runs `npm test` (ubuntu, Electron binary download
  skipped) + `npm run pack` (windows) to prove it still packages. No publish.
- **release.yml** — on push to master (a PR merge counts) and manually
  (`workflow_dispatch`, bump choice patch/minor/major, default patch). Sequence:

  1. checkout master → `npm ci`
  2. `npm version <bump>` → commit `ci: release v<x> [skip ci]` + annotated tag `v<x>`
     on master → push.
  3. `npm run dist -- --publish always` — **the dist script runs `version:patch` AGAIN**
     (package.json: `dist = npm run version:patch && electron-builder --win`, no tag),
     then electron-builder builds NSIS + portable with that second version and publishes
     to GitHub Releases.

  Verified behavior (re-checked against tags + Releases API 2026-11-30, release v0.1.8):

  - **Releases are TWO patches ahead of master's version at merge.** Master at merge `V`
    → bot tag/commit `v(V+1)` → published release **`V+2`**. Example: master 0.1.6 → tag
    `v0.1.7` → release v0.1.8. There is never a release for the bot-tag number, so
    release numbers skip (v0.1.7 was skipped entirely).
  - **After each run master's package.json = release − 1**; the next run's
    `npm version patch` bumps from there. Versions never collide, but the bot tag and
    the release never match.
  - **To land a target release R via a dev→master PR:** master's package.json must read
    `R−2` at merge time. If the PR carries no version change, the release is simply
    master's current version + 2.
  - **electron-builder's release tag targets the default branch, not master** — the
    release is created with `target_commitish=development`, so the `v(release)` tag
    (e.g. v0.1.8) points at the development tip while the bot tag `v(V+1)` points at the
    master release commit. Two tags per cycle.
  - Assets per release: `Certiorari-<v>-setup.exe`, `Certiorari-<v>-portable.exe`,
    `Certiorari-<v>-setup.exe.blockmap`, `latest.yml`.
  - Loop-safe: the bump commit carries `[skip ci]` AND pushes made with the built-in
    `GITHUB_TOKEN` don't trigger workflows. Needs the bot to push to master
    (branch-protection bypass).
  - **Version bumps live only on master** — development/feature branches normally carry
    stale versions (dev sat at 0.1.2 while master released 0.1.5). Don't `npm version`
    in a PR unless deliberately targeting a release number (remember the +2).
  - Note: `npm run dist` locally ALSO bumps the version (`version:patch`) — running it
    casually dirties package.json/package-lock.json.
  - Default branch is `development`; releases trigger only on `master` pushes
    (`master` is not the default branch — checkout/push in release.yml target it
    explicitly).

## The core mechanism (how a chosen cert gets presented)

1. Renderer records the user's choice → IPC `session:setCert` → main stores it in the
   `certForHost` Map (keyed by `url.host`), as `{ thumbprint, serialNumber, label }`.
2. The target site renders in a `<webview>` with a **unique in-memory partition**
   (`clientcert-N`). A fresh partition = fresh Chromium `NetworkContext`.
3. `app.on('select-client-certificate')` ([main.js](src/main/main.js)) fires during the
   TLS handshake. It looks up `certForHost`, finds the match in the server-offered `list`
   via `findCertInList` (SHA-1 thumbprint, serial fallback), `preventDefault()`s the native
   picker, and `callback(match)`. The private key never leaves Windows (CNG signs).

**Changing the cert** (the 🔐 button) updates the map, runs a "nuclear" reset, then mounts
a **new** partition so the handshake re-fires. See the next section — this is the subtle part.

**Popup windows** (`window.open` / `target="_blank"` inside the `<webview>`): main
intercepts them (`web-contents-created` → `setWindowOpenHandler` on every webview guest,
http(s) only) and opens a full app window instead of a bare Chromium one —
`index.html?popup=1&url=…&partition=…`, so the toolbar/cert button/status bar all exist
there too. The popup's webview mounts on the **opener's partition** (each window reports
its live partition via `session:registerPartition`), so it shares the opener's TLS
session, cookies, and cert; its cert button label is seeded via `session:getCert`.
`cert:applied`/`cert:diag` are delivered to the window that owns the handshaking webview
(`hostWebContents`), not always the main window. Note: changing the cert in a popup nukes
the shared old partition (opener included) and `certForHost` is global per host — windows
are not cert-independent.

## Known-tricky area: client-cert "stickiness" (ACTIVE)

Chromium caches the client-cert choice in `SSLClientAuthCache`, which is **per network
context and has no public clear API**. The only real reset is a brand-new partition. On
cert change ([renderer.js](src/renderer/renderer.js) `cert-btn` handler) we therefore:
`session:nuke` the old partition + default session (`closeAllConnections`, `clearAuthCache`,
`clearHostResolverCache`, `clearCache`, `clearCodeCaches`, `clearStorageData`, `clearData`),
then `mountWebview` on a fresh partition.

**Open question:** the user reported the cert sometimes not changing. We added an on-screen
diagnostic (status bar, bottom-right, channel `cert:diag`) showing `host`, `wcId`,
`defaultSession`, `offered` count, `want`, `matched`. Interpretation:
- new `wcId` + `isolated → "<cert>"` = working; any remaining stickiness is **server-side**.
- `⚠ SHARED session` (`defaultSession=true`) = the `<webview>` isn't isolating; the fresh
  partition can't reset the cache. **Planned fix if confirmed:** move the browser view +
  an explicit `session` object into the main process (`WebContentsView`) instead of relying
  on `<webview>` partitions.
Root cause not yet confirmed — needs the on-screen readout from a real run.

## Label templating (Liquid)

Cert labels are resolved by **Liquid templates matched on the cert issuer, scoped per site**.
Resolution order ([labels.js](src/main/labels.js) `resolveLabel`):
1. Rules for the current **canonical origin** (`https://host[:port]`, see
   [mappings.js](src/main/mappings.js) `canonicalizeUrl`).
2. Rules in the global `*` ("all sites") bucket.
3. Fallback: `certs.deriveCertLabel` → `CN - OU1 - OU2 … - OUn`.

First rule whose `issuer` matches wins (`issuerMatches`: issuer CN exact / `CN=…` form /
substring of full issuer DN, all case-insensitive). Templates render against a context of
`cn`, `ou[]` (0-indexed), `o`/`c`/`l`/`st`/`email`, `issuer.cn`, `dn`. Built-in Liquid
filters plus custom `skip: n` / `take: n`.

Store: `userData/mappings.json`, seeded on first run from
[default-mappings.json](src/main/default-mappings.json) (issuer `CN=Bob Enterprises`).
Edited in a **separate window** (editor.html/js, opened via "⚙ Label mappings" on the
picker) with live preview; saving broadcasts `mappings:changed` so the open picker
re-resolves labels.

## File map

```
src/main/
  main.js              app entry, select-client-certificate hook, certForHost map,
                       session:nuke, all IPC handlers, editor BrowserWindow, cert:diag
  certs.js             PowerShell enumeration of Cert:\CurrentUser\My; deriveCertLabel
                       (CN-OU FALLBACK), deriveCertSublabel, parseDNPairs/parseDN,
                       findCertInList. NO electron import (so npm run certs works).
  labels.js            Liquid engine, buildContext, issuerMatches, resolveLabel, preview
  mappings.js          per-origin + '*' template store, canonicalizeUrl, first-run seed
  default-mappings.json packaged seed (Bob Enterprises)
  secrets.js           DPAPI (safeStorage) password vault — opt-in, for the .pfx path
  config.js            remembers last URL
src/preload/preload.js contextBridge allowlist (the ONLY main<->renderer surface)
src/renderer/
  index.html/renderer.js  start screen, picker (search/expiry/mappings btn), browser, unlock
  editor.html/editor.js   label-mappings editor window
  styles.css/editor.css   dark theme
scripts/list-certs.js  standalone store dump
test/*.test.js         node:test unit tests (Electron-free helpers)
.github/workflows/     ci.yml (PR gate) + release.yml (auto-bump + publish)
build/                 icon.svg + icon instructions
```

The mappings editor also has **Export / Import** (whole-store JSON as a string: export
copies to the clipboard, import is a paste-in modal with a "replace all" option,
duplicate rules skipped on merge) via `mappings:export` / `mappings:import` IPC.

## Conventions & invariants

- **Security:** `contextIsolation: true`, `nodeIntegration: false`. Renderer reaches main
  ONLY through the explicit allowlist in `preload.js`. Remote content lives in an isolated
  `<webview>` (its own partition, no Node). Passwords are DPAPI-encrypted, opt-in, never
  plaintext. Cert `subject` strings are HTML-escaped before any `innerHTML` (see picker
  highlight).
- **User edit point:** `deriveCertLabel` / `deriveCertSublabel` in `certs.js` carry an
  `>>> EDIT ME <<<` banner. They are now the *fallback* (templates are primary), but the
  user still tweaks them.
- **Persistent state** (all under `%APPDATA%/certiorari`): `config.json` (last URL),
  `secrets.json` (DPAPI vault), `mappings.json` (templates). These are plain files, NOT
  session storage — `session:nuke`/`clearData` does not touch them.
- **Labels depend on URL:** `certs:list` takes `{ url }` and resolves labels for that
  origin. Don't call it without the current URL if labels matter.

## Gotchas

- **Build from native Windows, not WSL** — NSIS needs Wine under Linux (`spawn wine ENOENT`).
  The portable target builds from either.
- **Main-process `console.log` is invisible** unless launched from a terminal via
  `npm start`; the packaged exe shows nothing. That's why diagnostics also go on-screen.
- **A running instance won't pick up edits** — Electron has no hot reload; restart.
- **`dist/*.exe` can be stale** — rebuild after code changes.
- `electron-builder.yml` has a `publish: github` block (user-added) for `--publish`.

## Current status

Functionally complete: URL entry → cert picker (full-text subject search, expiry badges,
issuer-matched Liquid label templates) → mTLS browsing → change-cert with nuclear reset →
packaging. The one open thread is the cert-change stickiness investigation above.
