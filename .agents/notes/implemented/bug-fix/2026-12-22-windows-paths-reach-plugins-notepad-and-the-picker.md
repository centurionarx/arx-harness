# Agent Note: Windows paths load as plugins, open in Notepad, and leave the folder picker whole

Status: implemented

## Problem

Three host features misread or misroute a path on Windows.

- **Local plugins.** The [first-plugin tutorial](../../../../docs/user/develop/basic/index.md) requires an absolute path in a composition row. The Loader passes the row's name to Node's ESM loader, which reads it as a URL. `C:\…` then has the scheme `c:` and fails with `ERR_UNSUPPORTED_ESM_URL_SCHEME`. On every host, a `#`, `?`, or `%` in the path also changes which file the URL names. The root include converted absolute paths only when the caller supplied `bareModuleBaseUrl`, which the `arx` launcher does not.
- **Settings document.** The text-editor intent ran `Invoke-Item`, which uses the file association. A stock Windows associates no application with `.yaml`, so **Open configuration file** depended on software the user may not have.
- **Folder picker.** The UTF-16 reader stopped at the first code unit whose low byte is zero, such as U+0100 or U+AC00, instead of at the zero code unit. The returned path ended before that character and could name another existing directory.

## Decision

- `mountRootInclude` in [`app-boot`](../../../../packages/boot/app-boot/src/index.ts) always mounts its `Include` subclass, which converts an absolute path to a `file:` URL before import. `bareModuleBaseUrl` still decides only where bare package names resolve. The subclass keeps the fiber name `Include`, because the runtime inspection tool shows that name to the model.
- [`openNativeTextFile`](../../../../packages/util/native-command/src/path-opener.ts) opens Notepad on Windows and from WSL through `Start-Process`. `openNativePath` keeps `Invoke-Item`.
- `powershellLiteral`, which quotes the path for both commands, also doubles U+2018 to U+201B. PowerShell treats them as single quotes, so a path with one of them ended the literal early and PowerShell parsed its remainder as code.
- The picker's [`readUtf16`](../../../../packages/host/directory-picker-native/src/win32-dialog-bindings.ts) compares whole 16-bit code units with zero.

The `app-boot` test uses a directory with `#` in its name, so it fails without the conversion on every host, and on Windows it also covers the drive letter. [`path-opener-windows.spec.ts`](../../../../packages/util/native-command/tests/path-opener-windows.spec.ts) starts the real Notepad on Windows only. The picker test uses the simulated COM objects.

## Alternatives considered

**Convert the path in the vendored `EntryTree.import`.** Every tree would get the conversion, but it adds a local modification to vendored source. The root include, nested `cordis:include` rows, and the [agent preset tree](../../../../packages/preset/agent-presets/src/mount.ts) convert; a nested include mounted by its package name, `@arx-ai/cordis-plugin-include`, does not.

**Try the file association first and fall back to Notepad.** A user with a YAML editor would keep it. An association with a browser would still take the document, which is the case the macOS `open -t` branch avoids, and `Invoke-Item` can show an application chooser instead of failing, so no error would start the fallback.

**Start `notepad.exe` directly.** The shared runner waits for the process to exit and hides its window, so the request would stay pending behind an invisible Notepad.

## Consequences

- A Windows user whose `.yaml` files open in another editor now gets Notepad from **Open configuration file**, the only caller of the text-editor intent.
- Desktop Linux still uses the file association for text documents, because it has no standard text-editor command.
- A row that already percent-encoded its absolute path, such as `/x/a%20b/p.mjs` for the directory `a b`, no longer loads. The row must hold the path as the filesystem spells it, or a complete `file:` URL.
- The vendored HMR service resolves the row's original name, so in a composition that enables module reload it does not reload a plugin whose absolute path contains `#`, and the same is expected for a drive-letter path. These plugins did not load at all before.
