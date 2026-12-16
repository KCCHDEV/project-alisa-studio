# Windows installer for the 2.2.3 release

From the repository root on macOS, run:

```sh
sh windows-assets/2.2.3/assemble.sh
```

This joins 17 binary parts and verifies the SHA-256 checksum. Upload the resulting EXE, its adjacent .sig and SHA256SUMS.txt. Do not attach the parts. The EXE is already signed for Tauri updates. The update signature is separate from Windows Authenticode.

For in-app updates, combine the Windows files with the Mac updater archive and its signature using [the release instructions](../../docs/UPDATES.md). Use the same private signing key as the Windows build. Keep that key off GitHub. Publish the generated latest.json only when every asset it references is uploaded. For a first installation on Mac also attach the DMG.
