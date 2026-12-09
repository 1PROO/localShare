# TwinSync Pro Workspace Rules

## 1. Automatic GitHub Release Workflow (Standing User Requirement)

Whenever code modifications, fixes, or features are completed in this repository:

1. **Verify Locally First**:
   - Run syntax checks on all core JS files:
     `node --check main.js preload.js database.js meshNetwork.js sandboxManager.js mobileServer.js networkHealth.js tests/integration.test.js`
   - Run `npm run build` to compile the Vite renderer (`dist-renderer/`).
   - Run `npm test` and confirm **100%** of integration test suites pass cleanly.
2. **Bump Version & Update Release Notes**:
   - Increment semantic `"version"` in `package.json` and `package-lock.json` (`patch` for bug fixes, `minor` for new features or major fixes).
   - Update `.github/workflows/build-release.yml` so the `body:` under `Publish GitHub Release` clearly documents all new features and fixes for `${{ steps.meta.outputs.tag }}` (and keep the test suite count in `Run <N>-suite P2P integration tests` accurate).
   - Re-run `node --check`, `npm run build`, and `npm test` after version/workflow edits before committing.
3. **Commit & Push to `main`**:
   - Stage only intentional repository files (never commit untracked local desktop shortcuts such as `WorkMesh.desktop` or `WorkMesh.sh`).
   - Commit with a clear `vX.Y.Z: ...` message and push to `origin main`.
   - Do **not** manually push a separate `v*` tag alongside `main`, because `.github/workflows/build-release.yml` automatically triggers on `push` to `main`, builds the Windows installer (`x64` + `ia32`), verifies NSIS CRC32 + `-win.zip` + `SHA256SUMS.txt`, and publishes Release `v<version>`.
4. **Verify GitHub Actions & Release Publication**:
   - Locate the triggered `build-release.yml` workflow run for the pushed commit via `gh run list --workflow=build-release.yml`.
   - Wait for completion via `gh run watch <runId> --exit-status` and confirm both `verify` and `build-and-release-windows` jobs succeed.
   - Verify via `gh release view v<version>` that the Release exists, is marked Latest, contains clear changelog notes, and attaches `.exe`, `-win.zip`, and `SHA256SUMS.txt` assets.

## 2. Codebase Static Invariants (Enforced by Integration Tests)

- **Zero "mute" word**: Never use the identifier or word `mute` (matched by `/\bmute\b/i`), even in comments, inside `src/renderer/components/ChatWorkspace.jsx`, `database.js`, `mobileServer.js`, `preload.js`, or `src/renderer/webBridge.js`.
- **Zero browser storage**: Never use `localStorage`, `sessionStorage`, or `document.cookie`, even in comments, inside `src/renderer/webBridge.js` or `src/renderer/components/WebPortalAuth.jsx`.
- **Preserve developer credit**: Keep `"مستر أيمن أكرم"` / `"Mr. Ayman Akram"` intact in `src/renderer/i18n.js`, `src/renderer/components/SettingsView.jsx`, and `src/renderer/components/WebPortalAuth.jsx`.
- **Desktop-only web routing**: Do not reintroduce `src/mobile/` or mobile-vs-desktop UI switching; all clients route to `/desktop/`.
