---
name: discordcon-release
description: Build, verify, version-bump, and release DiscordConApp (여기서까지콘을써야겠냐) via GitHub Actions tag push.
---

# DiscordConApp Release & Build Workflow

## Build & Test Commands
- **TypeScript + Vite build**: Run `pnpm --filter @discordcon/core build; pnpm --filter @discordcon/desktop build` (instead of `pnpm build` or `pnpm -r build`, both of which can trigger `ERR_PNPM_IGNORED_BUILDS` for `esbuild` in pnpm v10).
- **Local release binary (without installer)**: Run `pnpm --filter @discordcon/desktop tauri build --no-bundle`. Do **not** run `cargo build --release` directly — without `tauri/custom-protocol`, the resulting binary still points at `devUrl` (`http://localhost:1420`) and fails with `ERR_CONNECTION_REFUSED` when the dev server is off.
- **Adding a Tauri plugin — pin the JS package minor to the Rust crate in `Cargo.lock`**: `tauri build` aborts with `Found version mismatched Tauri packages (e.g. tauri-plugin-dialog (v2.8.4) : @tauri-apps/plugin-dialog (v2.9.0))` when npm and Rust plugin minors differ. Check the locked crate version (`grep -A1 'name = "tauri-plugin-<x>"' apps/desktop/src-tauri/Cargo.lock`) and pin the npm dep to that minor (e.g. `"@tauri-apps/plugin-dialog": "~2.8.4"`), then re-lock pnpm.
- **Host shell note (this machine)**: Hermes' bundled `git.exe` fails with `Permission denied`; prepend `export PATH="/c/Program Files/Git/cmd:$PATH"` so `git` and `gh` (which shells out to git) use the system Git 2.51. HTTPS push needs the gh credential helper: `git -c credential.helper= -c 'credential.helper=!C:/Users/wavy/AppData/Local/Programs/gh/bin/gh.exe auth git-credential' push origin main v<version>`.
- **Rust tests** (also updates `Cargo.lock` after version bump): `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml --lib` — `--lib` skips the bin target, which fails on Windows with `os error 740` (requested operation requires elevation) because the desktop exe manifest requires admin and cannot be launched as a test runner.

## Version Bump & Release Checklist
- **SemVer monotonicity (critical for auto-updater)**: `tauri-plugin-updater` compares versions using SemVer integer segments (`MAJOR.MINOR.PATCH`), not decimal floats. Always check `gh release list -L 5` before bumping so the new version is strictly greater in SemVer than the highest released tag (e.g., after `0.1.61`, `0.1.7` is treated as *older* because `61 > 7`, breaking auto-update; use `0.1.62+` or bump `MINOR`/`MAJOR`).
1. Update the version string in all 4 files:
   - `package.json`
   - `apps/desktop/package.json`
   - `apps/desktop/src-tauri/Cargo.toml`
   - `apps/desktop/src-tauri/tauri.conf.json`
2. Run `pnpm --filter @discordcon/core build`, `pnpm --filter @discordcon/desktop build`, and `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml` to verify both packages and sync `apps/desktop/src-tauri/Cargo.lock`.
3. Stage the intended tracked files (watch out for untracked local files like `CON.ai` before staging), commit, create tag `v<version>`, and push both `main` and the tag:
   ```powershell
   git tag v<version>
   git push origin main v<version>
   ```
   Pushing `v*` triggers `.github/workflows/release.yml` (`tauri-apps/tauri-action`) to build the signed NSIS installer and updater `latest.json`.
