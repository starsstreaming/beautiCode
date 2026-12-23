# beauticode-desktop

Windows-only aggregate package for the beautiCode desktop hosts. Requires Node.js 22 or newer.

The source workspace installs on Linux for CI validation. `npm run desktop:pack`
adds the Windows-only npm platform restriction to the distributable; running
Windows installation commands on another platform remains unsupported.
Linux users install the separate [`beauticode-linux`](../beauticode-linux/README.md)
package instead.

Codex MSIX safety notice: direct launching an executable inside WindowsApps
loses its package identity and can prevent Codex from starting. This package
uses package-aware activation and refuses the unsafe direct-launch route, but
the MSIX CDP repair path still needs a controlled original-icon restart test.
Treat Codex MSIX startup repair as unverified until that test passes; other
hosts are unaffected.

Install the package from npm:

```sh
npm install -g beauticode-desktop --foreground-scripts
```

`--foreground-scripts` makes npm show the package's postinstall reminder. npm
7 and newer hide lifecycle output by default. After installation, run the
printed command to install the background guardians and shortcuts:

```sh
beauticode-desktop all install
```

For a project-local install, use:

```sh
npm install beauticode-desktop --foreground-scripts
npm exec -- beauticode-desktop all install
```

The npm `postinstall` hook only prints this reminder; it does not change system
settings or install guardians by itself. If npm scripts are disabled, run the
command manually.

`all install` writes this Windows user's startup integration and Start Menu
shortcuts. It does not start the desktop clients. Use `all status` and
`all health` to inspect installation and live host state.

The command prepares supported clients already installed on the PC and creates
`beautiCode Codex (背景)`, `beautiCode WorkBuddy (背景)`, `beautiCode Cursor (背景)`
`beautiCode Doubao (背景)` and `beautiCode DoubaoWork (背景)` shortcuts in the current user's Start Menu for
installed hosts. Open one of these shortcuts to pass CDP at the first launch.
The installer does not start clients or change their original icons or binaries.
Node.js >=22 is required.

```text
beauticode-desktop dsh install|status|uninstall|health
beauticode-desktop codex install|status|uninstall|health
beauticode-desktop workbuddy install|status|uninstall|health
beauticode-desktop cursor install|status|uninstall|health
beauticode-desktop doubao install|status|uninstall|health
beauticode-desktop doubaowork install|status|uninstall|health
beauticode-desktop all install|status|health
```

`all install` detects supported clients already present on this Windows PC,
installs or updates their background integration one by one, and prints a
per-host result. `installed` means the plugin or guardian was verified, not
that a closed client's background is already visible. `skipped` means the
client was not detected, `conflict` means a user-owned DSH plugin Junction was
left untouched, and `failed` gives a specific reason. Missing clients are skipped; one failure does not prevent the
others from being attempted. It does not launch a missing client. A newly
started client from its original icon without CDP may be restarted once by its
installed guardian. DSH uses its plugin and does not need a CDP shortcut.
The new shortcuts point at the stable local runtime, so clearing an `npm exec`
cache does not break them. If a client is already running without CDP, its
background shortcut reports `already-running-without-cdp` in
`%LOCALAPPDATA%\beautiCode\hosts\<host>\quick-launch.json` and does not close
your session; close that client normally and open its background shortcut.
`all status` is read-only. Use a per-host command for custom installation
paths that detection cannot find, or to uninstall a host individually. Cursor
can also be discovered from a verified Windows uninstall registration (for
example, a non-default `D:\cursor` install).

Doubao Work uses its own Windows registration, `DoubaoWork.exe`, state and shortcut.
Its guardian only attaches to a compatible session. It does not restart the client.
If you installed a new package, check its help and run the relevant host's
`install` when ready to refresh an older local runtime.

## Doctor

Run `beauticode-desktop doctor` for all hosts or add `--host doubaowork` to focus on one.
Choose `--json` for automation or `--markdown > doctor.md` for an issue attachment.
Doctor only reads local state and existing health probes. It does not start, stop or
repair clients, send reports, or include paths, media names, raw errors or page contents.
Review the file before sharing. Stable 1.0.1 and test.22 predate this command.

Exit 0 means every selected host returned `OK`, `CLEARED` or `NO_BACKGROUND`.
Exit 1 means at least one result needs attention or could not be verified, including
absent hosts. Exit 2 indicates incorrect arguments or a CLI error. Each JSON host
includes a stable code, reason, advice, action and update flags, and limited evidence.
An entry check alone (Codex), plugin wiring (DSH), or an opaque iframe cannot
confirm rendered media. Even `OK` covers only measured visibility and known backdrops.

## Theme management (candidate)

Only this `beauticode-desktop` aggregate package includes the `themes` and `doctor --ui` CLI commands. `beauticode-linux`, standalone `beauticode-dsh`, and stable `1.0.1` do not include them.

### Build and verify offline from the PR repository (Windows PowerShell)

Requires Node.js 22 or 24. Run these commands from the repository root. Building from source requires devDependencies from `package-lock.json` (such as `typescript` and `@types/node` from the npm registry), so an offline machine with an empty cache cannot run `npm ci` directly. Keep online build-cache preparation separate from offline packing and offline tarball installation. This demo avoids global installation, does not install `latest` from npm, and modifies no desktop wiring, guardians, shortcuts, or live host data.

**Step 1 — Build prerequisite (run once while online): prepare the npm build cache**

Create a brand-new npm cache directory and populate it with the lockfile dependencies (without running lifecycle scripts). For an air-gapped build machine, copy the repository together with `$npmCache`.

```powershell
$ErrorActionPreference = 'Stop'
$npmCache = Join-Path $env:TEMP ("beauticode-npm-cache-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $npmCache | Out-Null
npm ci --ignore-scripts --cache $npmCache
if ($LASTEXITCODE -ne 0) { throw "npm ci cache preparation failed (exit $LASTEXITCODE)" }
```

**Step 2 — Offline build and pack (uses the prepared `$npmCache`, no network required)**

In a new shell or on the offline machine, set `$npmCache` to the directory prepared in step 1 first. Start from a separate clean checkout; this step refuses an existing `.\artifacts\desktop-aggregate` staging directory instead of removing it, and every native command checks `$LASTEXITCODE` immediately so a build failure stops before packing stale artifacts.

```powershell
$ErrorActionPreference = 'Stop'
if (-not $npmCache -or -not (Test-Path -LiteralPath $npmCache -PathType Container)) {
  throw 'Set $npmCache to the pre-populated npm cache directory from step 1 first.'
}
npm ci --offline --ignore-scripts --cache $npmCache
if ($LASTEXITCODE -ne 0) { throw "Offline npm ci failed (exit $LASTEXITCODE)" }
if (Test-Path -LiteralPath .\artifacts\desktop-aggregate) {
  throw 'Use a clean, separate checkout with no existing artifacts/desktop-aggregate directory.'
}
npm run desktop:pack
if ($LASTEXITCODE -ne 0) { throw "desktop:pack failed (exit $LASTEXITCODE)" }
$packDir = Join-Path $env:TEMP ("beauticode-pack-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $packDir | Out-Null
npm pack .\artifacts\desktop-aggregate --ignore-scripts --pack-destination $packDir
if ($LASTEXITCODE -ne 0) { throw "npm pack failed (exit $LASTEXITCODE)" }
$tarballs = @(Get-ChildItem -LiteralPath $packDir -Filter "beauticode-desktop-*.tgz")
if ($tarballs.Count -ne 1) { throw "Expected 1 tarball in $packDir, found $($tarballs.Count)" }
$tarball = $tarballs[0].FullName
```

**Step 3 — Offline tarball install and verification (independent of the build cache, no network required)**

The packed `beauticode-desktop-*.tgz` has no external runtime dependencies. Given `$tarball` (or if you already have a verified tarball, set `$tarball` and run only this step), install into a brand-new prefix with its own empty cache and isolated `--root` store.

```powershell
$ErrorActionPreference = 'Stop'
if (-not $tarball -or -not (Test-Path -LiteralPath $tarball -PathType Leaf)) {
  throw 'Set $tarball to the packed beauticode-desktop-*.tgz file first.'
}
$demoDir = Join-Path $env:TEMP ("beauticode-demo-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $demoDir | Out-Null
$prefix = Join-Path $demoDir "prefix"
$store = Join-Path $demoDir "store"
$installCache = Join-Path $demoDir "install-cache"
New-Item -ItemType Directory -Path $prefix, $store, $installCache | Out-Null
New-Item -ItemType File -Path (Join-Path $prefix "package.json") -Value '{"private":true}' | Out-Null
npm install --prefix $prefix --offline --ignore-scripts --no-audit --no-fund --cache $installCache $tarball
if ($LASTEXITCODE -ne 0) { throw "Offline tarball install failed (exit $LASTEXITCODE)" }
$cli = Join-Path $prefix "node_modules\.bin\beauticode-desktop.cmd"
& $cli themes --help
if ($LASTEXITCODE -ne 0) { throw "themes --help failed (exit $LASTEXITCODE)" }
& $cli themes list --root $store
if ($LASTEXITCODE -ne 0) { throw "themes list failed (exit $LASTEXITCODE)" }
```

Run `<cli> themes --help` to see all supported commands (`manage`, `list`, `edit`, `apply`, `delete`, `relink`, `export`, `import`, `copy`, `recover`). Run `<cli> themes manage --host codex` or `<cli> doctor --ui [--host <host>]` to start a private loopback page. Keep the printed URL local and press Ctrl+C to stop the server. In `doctor --ui`, `--ui` must immediately follow `doctor`. `--host` selects only which host's theme library is shown (default `codex`), while all six hosts are still diagnosed. Doctor never applies a repair.

### Avoiding guardian conflicts and preparing live edits

For tests and trials, always prefer a separate isolated `--root <local-absolute-path>` directory so live host data and guardians stay untouched.

Before changing live host data, follow these steps.

1. Close the target client.
2. Ensure no guardian is running for that host. There is no general `stop` command, and you must not manually delete PID files (`wb-runner.pid` or `runner.pid`) or manually kill processes. For WorkBuddy on Windows, never assume `workbuddy uninstall` succeeding (or `wb-runner.pid` being absent) proves the guardian has stopped; verify via the system process list (inspecting full command lines) that no `wb-cdp-runner.mjs --watchdog` process is running.
3. Create and verify a separate offline backup, kept apart from theme exports.
4. Keep program rollback and data recovery separate. Neither step overwrites existing directories in place.

Guardian lifecycle scope varies by host. `dsh` uses a Cordis plugin and has no guardian, so closing DeepSeek Harness is enough (do not run `dsh uninstall` to pause a guardian). Only the five hosts that support guardian startup wiring (`codex`, `workbuddy`, `cursor`, `doubao`, `doubaowork`) stop their managed guardian via `<host> uninstall`. Running `<host> uninstall` on one of those hosts also removes beautiCode's startup wiring (Codex's scheduled task or Run entry, WorkBuddy's startup VBS and managed `WORKBUDDY_REMOTE_DEBUGGING_PORT` user environment variable, or the desktop host's startup VBS) and removes that host's beautiCode background Start Menu shortcut, while preserving saved themes and host state. **Important for WorkBuddy on Windows**: `scripts/wb-setup.mjs` treats process-query failures as an empty list, ignores the `taskkill` exit code, and still removes `wb-runner.pid` while reporting completion, whereas the theme manager only checks whether `wb-runner.pid` exists. Before editing live WorkBuddy data, always confirm via the system process list (inspecting full command lines) that no `wb-cdp-runner.mjs --watchdog` process is running; do not edit live data if one is still active. After finishing live edits, restore startup wiring and restart the guardian by running `<host> install` with the same local verified `beauticode-desktop` executable, then confirm with `<host> status` (and `<host> health` if needed). Per-host `<host> install` restores startup wiring and the guardian without recreating Start Menu shortcuts, which are created by `all install`.

### Snapshots, backups, and host limits

Codex and DSH support configuration backups, portable archives, cross-host `copy --media`, and snapshot `recover`. Export saves settings only by default. Pass `--media` explicitly to include media files. Always review the preview for imports, relinks, and root mappings before adding `--confirm`.

For Codex and DSH, persistent `snapshots/library-*` backups are created only by saved-library mutations (`mutateLibrary` operations such as `edit`, `delete`, confirmed `relink`, confirmed `import`, confirmed `copy`, and confirmed `recover`), and `themes recover` restores deleted saved themes from them. Codex and DSH `apply` uses only a temporary `snapshots/snap-*` active backup that is removed on success and provides no undo.

Native `state.json` clients (`workbuddy`, `cursor`, `doubao`, `doubaowork`) reject edits whenever a guardian PID record (`wb-runner.pid` or `runner.pid`) is present and separately write `state-backup-*.json` before writes. For WorkBuddy on Windows, absence of `wb-runner.pid` alone does not prove the guardian has exited—confirm via the system process list that no `wb-cdp-runner.mjs --watchdog` process is running before editing. Reopen the client after saving edits so changes take effect. Persistent `snapshots/library-*` and `state-backup-*.json` files use disk space and remain on disk until you remove them.

See the [upgrade guide](https://github.com/starsstreaming/beautiCode/blob/main/docs/theme-manager.md) and [recovery instructions](https://github.com/starsstreaming/beautiCode/blob/main/ROLLBACK.md).

## Health

`all health` is a read-only live snapshot. It reports installation and
guardian state, whether the host is open, loopback CDP connectivity, the host
navigation anchor, and the injected entry/style/stage where that adapter can
inspect them. `host-ui-updated`, `entry-missing`, `partial-injection`, and
`cdp-missing` identify different repair stages. DSH uses a plugin rather than
a CDP guardian, so its health result reports plugin presence only. WorkBuddy,
Cursor and Doubao runners also record health-state transitions and elapsed
startup-repair stages in their existing logs.

For Codex, WorkBuddy, Cursor and Doubao, only a single verified main process
younger than 10 seconds is eligible for one controlled CDP restart. A client
closed by its user stays closed. An older or ambiguous process is never
terminated; close it normally and reopen it to give the guardian a fresh
launch. A controlled relaunch that still lacks CDP will not be restarted in a
loop. `guardian: not-running` calls for checking the installed watchdog;
`state: waiting-for-launch` means the guardian is ready and the client is
closed. Upstream CDP refusal or UI changes are reported, not retried forever.

`status` is read-only. The package carries its own compiled adapters and
host runners; it does not require the beautiCode source repository or private
workspace packages at runtime.

`codex health` is also read-only, but reports runtime health rather than the
installation marker: owned scheduled task, outer guardian, Codex process,
loopback CDP, selected main page, and visible/offscreen background entry.
It never launches or restarts Codex. On Windows, Codex install uses a
current-user, limited-privilege logon task with bounded failure restart; an
already-running Codex without CDP after the 10-second repair window must be
reopened by the user. Uninstall removes only the owned task and legacy Run
value, preserving backgrounds and themes.

WorkBuddy creates its background stage as soon as its navigation is mounted.
Explicitly cleared state and saved media take precedence over the bundled
default wallpaper. Its runner writes a rotating log directly to
`%LOCALAPPDATA%\beauticode\logs\wb-runner.log`, including launches through
the hidden login VBS. `workbuddy status` reports the log's presence, writable
status and update time; a missing or empty log alone does not prove the
guardian has stopped. Theme-name diagnostics use per-process keyed hashes and
lengths only; they do not rewrite existing theme names.

On Windows and Linux, a failure to stop the previous WorkBuddy guardian or
launch its replacement triggers a rollback of the installation files and
startup settings. This does not restart a guardian that already exited.
After the launcher starts, the installer waits up to ten seconds for the new
watchdog to register. A registration timeout leaves the new settings in place
because the watchdog may still be starting. Check the runner log and run
`beauticode-desktop workbuddy status` before retrying.

On install, host runners are copied into the user-owned stable runtime under
`%LOCALAPPDATA%\\beautiCode\\runtime`. Startup entries invoke only the stable
launcher; they resolve an absolute Node.js >=22 at login and ignore
WorkBuddy-managed sandbox Node paths. A verified sandbox Node is copied into
that host runtime only as a recorded fallback. Moving or removing the npm
package after install therefore does not invalidate the runner. Uninstall
removes only beautiCode's startup wiring and preserves host state and media.
