# Signed desktop updates

**2.2.3 availability** — The published feed includes Windows x64 only. Install the Intel Mac DMG manually. A Mac update requires an app archive signed with the existing updater key.

The first installation of 2.2.3 adds the updater. Older clients need that installer once. Use **Help → Check for updates** or the download icon by Quota. Production clients also check at launch and every six hours. A download stays in memory until the app quits. The installer runs only after the user chooses **Install & restart**.

## Build from GitHub

Open [Actions](https://github.com/KCCHDEV/project-alisa-studio/actions/workflows/ci-build.yml), select **Run workflow**, choose the branch and the build target, and run it. The current workflow must be on the default branch for the new menu to appear. Pushing a branch under `build/` also starts a test build for all targets. Pull requests run verification only.

The run summary lists downloadable artifacts for 14 days. Each archive contains the installers and SHA256SUMS.txt. Pick Windows x64 for EXE and MSI, macOS aarch64 for Apple silicon DMG, macOS x86_64 for Intel DMG, or Linux x64 for deb and AppImage. Manual builds do not publish a release or use the updater signing key. If GitHub blocks jobs before any steps start, check the annotations in the run summary.

## Release setup

Back up the private key outside the checkout in a password manager. The initial local key was generated in `.signing/alisa-updater.key`. Keep its contents out of source control, logs and release assets. The public key is embedded in `src-tauri/tauri.conf.json`. Changing it without a migration breaks updates for existing installations.

Set the GitHub Actions secret `TAURI_SIGNING_PRIVATE_KEY` to the complete private key contents. Use `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` only for a password-protected key. These signatures authenticate Tauri updates. Windows Authenticode and macOS signing and notarization are separate.

1. Set the same version in package.json and src-tauri/tauri.conf.json and update RELEASE_NOTES.md.
2. Test the tagged revision on each target. Push a lowercase tag matching the version, e.g. v2.2.3, when ready to publish.
3. The workflow builds Windows x64, macOS Apple silicon, macOS Intel and Linux x64. It verifies the signed NSIS, app archive and AppImage and publishes them alongside latest.json, the DMG, MSI and deb. The feed supports the Windows NSIS, Mac app and AppImage installations. Use the package manager for deb installs.
4. Check that the public GitHub latest release exposes latest.json and every referenced asset. Verify on an older updater-enabled installation. The same version should report no update. Missing manifests or network failures should offer a retry.

## Manual builds

Supply the same signing key via the environment when bundling. To keep it off a developer Mac, build the native app there and sign the update archive in a trusted release environment. For a local signed Apple silicon build with the key already available, run from the repository root:

```sh
bun install --frozen-lockfile
TAURI_SIGNING_PRIVATE_KEY="$(cat .signing/alisa-updater.key)" bunx tauri build --ci --config src-tauri/updater.conf.json --bundles app,dmg
```

For Windows use `--bundles nsis`. Keep the adjacent .sig file with each package. For manual publication collect only the current version under a clean packages directory. Place the Mac archive and signature in packages/alisa-macos-aarch64 (or alisa-macos-x86_64 for Intel). Generate the complete feed from the combined set before uploading the contents of publish to the matching release:

```sh
bun scripts/update-manifest.ts packages publish v2.2.3 windows-x86_64 darwin-aarch64
```

Publish the DMG separately for first installs. A partial feed can leave users on other architectures unable to check for updates.
