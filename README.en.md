<!-- hello,starstreaming. -->
<div align="center">
  <h1>beautiCode</h1>
  <p>
    <a href="./README.md">中文</a> · <strong>English</strong>
  </p>

  <img width="1672" height="941" alt="ba6a554d-08c1-4d99-abd0-b0ce94478c73" src="https://github.com/user-attachments/assets/d010a8ce-b131-47ef-a1aa-3a473290a4f8" />

</div>

<p align="center">
  <strong>One tool to give every agent client a dynamic skin.</strong>
</p>

<p align="center">
  A wallpaper, an anime episode, a rainy window scene—place it behind the chat in DeepSeek Harness, Codex Desktop,<br>
  WorkBuddy, Cursor, or Doubao, where it quietly stays.
</p>


https://github.com/user-attachments/assets/f1b52d41-aea4-4330-80e1-5a90c344360e


---

## What is it?

beautiCode is a local dynamic skin tool: it places images, videos, or wallpapers with atmospheric effects behind the interface of the AI coding client you use. Code, input fields, and buttons keep working as usual—it does not turn the window into a player; the picture stays behind the chat and workspace.

Skins come from two sources:

* **Skin Center**: an online catalog where you can browse, search, and install reviewed skins with one click. They are downloaded to your computer and applied automatically.
* **Local import**: pick your own images or videos from a system folder (JPG / JPEG / PNG / WebP / AVIF, MP4 / MOV).

Imported content can be saved as named themes and switched at any time; video themes remember their last playback position.


## Supported clients

| Client | Integration | Platform | Status |
|---|---|---|---|
| **DeepSeek Harness** | Cordis plugin with an embedded **Background** panel in Settings | Windows | ✅ Recommended, no tray required |
| **Codex Desktop** | Tray or local CDP injection | Windows | ✅ Supported |
| **WorkBuddy** | Official CDP switch + background injection daemon | Windows / macOS | ✅ Supported |
| **Cursor** | Desktop CDP daemon | Windows | ✅ Supported (baseline 3.18.9) |
| **Doubao** | Desktop CDP daemon | Windows | ✅ Supported (baseline 2.29.12) |
| **[Doubao Work](docs/host-adapter-doubaowork.md)** | Independent `doubaowork` adapter, attach only | Windows | In source and the test package. Missing from stable 1.0.1 |

beautiCode does not modify any client's installation files or publish patches on behalf of vendors—DSH uses the official plugin interface, while desktop clients use injection through a local debugging port on `127.0.0.1`. It can be cleanly uninstalled at any time.

## Skins and themes

### Skin Center

Open **Skin Center** inside the client (from DSH Settings or the injected panel in each client). Search by name, filter by image or video, and click a card to install: download → save as a local theme → apply to the current window, with progress shown in real time. Uploads and reviews happen on the Skin Center website; only approved skins appear in the catalog, and their source and version are recorded in the theme information.

### Local import

Pick a file with the system's native file picker and give it a name (1–80 characters) to create a theme. Themes only record the name, type, and original path—moving or deleting the file makes the theme unavailable. Clearing the background does not delete saved themes.

### Dynamic skins

* **Video backgrounds**: MP4 / MOV videos play in a loop, muted by default, with sound available manually. If autoplay with sound is blocked, playback continues muted and a notice appears.
* **Atmospheric effects**: built-in presets such as **Gallery Window** add rain, ripples, and lighting layers to images, bringing still wallpapers to life.
* **Smart dimming**: the home screen keeps the wallpaper's original brightness; entering a working session dims it automatically to keep text readable (DSH / Codex / WorkBuddy).

### Theme management

Save the current background as a theme, switch themes at any time, or delete them. Video playback positions are saved per theme, so switching back resumes where you left off.

### Theme Manager 2.0 (candidate)

Only the `beauticode-desktop` desktop aggregate package includes the new `themes` and `doctor --ui` CLI commands. `beauticode-linux`, standalone `beauticode-dsh`, and stable `1.0.1` do not include them.

#### Build and try locally offline (Windows PowerShell)

Requires Node.js 22 or 24. Run these commands from the repository root. Building from source requires devDependencies from `package-lock.json` (such as `typescript` and `@types/node` from the npm registry), so an offline machine with an empty cache cannot run `npm ci` directly. Keep online build-cache preparation separate from offline packing and offline tarball installation. These steps avoid global installation, do not install `latest` from npm, and modify no desktop wiring, guardians, or live host data.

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

For tests, use a separate isolated `--root <local-absolute-path>` directory. When managing a live store with your local verified executable, run `<cli> themes manage --host codex` and open the private loopback URL in your browser to search, favorite, tag, batch-edit, and preview saved themes. Run `<cli> doctor --ui` to open the read-only dashboard. Adding `--host <host>` changes only which host's theme library is shown (default `codex`), while all six hosts are still diagnosed.

There is no general `stop` command. Before editing live data, close the target client, do not manually delete PID files, and do not manually kill processes. `dsh` uses a plugin and has no guardian. Only the five hosts that support guardian startup wiring (`codex`, `workbuddy`, `cursor`, `doubao`, `doubaowork`) stop their managed guardian via `<host> uninstall`, which also removes startup wiring, that host's background Start Menu shortcut, and WorkBuddy's managed port environment variable while preserving saved themes and state. Current `scripts/wb-setup.mjs` verifies WorkBuddy guardian ownership and termination before removing `wb-runner.pid` (failing closed and retaining the PID record if querying or stopping fails); if you are migrating from an older build before upgrading, still confirm via `workbuddy status` or the system process list that no `wb-cdp-runner.mjs --watchdog` process remains running before editing live data. Restore afterward by running `<host> install` with the same local verified executable and checking `<host> status` (Start Menu shortcuts are recreated by `all install`). Keep a verified [offline backup](ROLLBACK.md) separate from theme exports. Program rollback and data recovery are handled separately and never overwrite existing directories in place.

Changes and deletions no longer create automatic backups. Existing snapshots and state backups are preserved. Codex and DSH can restore deleted themes from older snapshots using `themes recover`. Before deleting managed media, export a portable archive with `--media`. The default export includes only configuration. See [compatibility and recovery](docs/theme-manager.md) for other clients.

## Installation

### Copy this request to your agent (easiest)

```sh
Please run npm install -g beauticode-desktop --foreground-scripts && beauticode-desktop all install on my computer to install the latest beautiCode. Keep running clients open and preserve my work. If anything goes wrong, diagnose and resolve it with beauticode-desktop all status / all health, and make sure each host's daemon is installed and can inject automatically. A result of ok:true means success; skipped for a client that is not installed and wait-for-launch for a client that is not running are both normal. Finish with a brief report of the installation results, unresolved issues, and how to open the background controls.
```

### Set up all installed clients with one command (Windows) (manual installation)

```sh
npm install -g beauticode-desktop --foreground-scripts
beauticode-desktop all install
```

If npm skips the installation reminder, run `beauticode-desktop --help` to see the setup steps. The second command creates startup entries for the current user. Check the result with `beauticode-desktop all status`.

`all install` detects clients installed on your computer, sets up their background integration one by one, and creates Start menu shortcuts with background support for detected clients. It does not start the clients for you. For a client enabling CDP for the first time, launch it once using the new shortcut.

### Linux (x64, source preview)

The public npm installation path is not verified. These commands build a local candidate only; they do not install a guardian or launch a client. Linux installation and autostart require separate validation.

```sh
sudo apt install zenity          # file picker (or kdialog on KDE)
npm ci --ignore-scripts
npm run build
node scripts/pack-desktop-aggregate.mjs --linux
```

Supports Codex (ChatGPT desktop app), Cursor and WorkBuddy; requires Node.js 22+. Guardians go to `~/.config/autostart` and the "(背景)" launchers to `~/.local/share/applications`; no root needed. There is no tray on Linux, so built-in animated ambience themes (e.g. the rainy window) are not available. See [packages/beauticode-linux/README.md](packages/beauticode-linux/README.md).

### For DeepSeek Harness only

```sh
npx beauticode-dsh
dsh web
```

After installing the plugin, open DSH **Settings**. A **Background** entry appears in the left navigation, with no tray required. You can also enter `/bg <file path>`, `/bg-theme <name>`, or `/bg-clear` in the chat, or simply ask the AI to change the background.

### Check and manage individual clients

```sh
beauticode-desktop all status
beauticode-desktop all health
beauticode-desktop <dsh|codex|workbuddy|cursor|doubao|doubaowork> <install|status|uninstall|health>
beauticode-desktop doctor --host workbuddy
beauticode-desktop doctor --json
beauticode-desktop doctor --markdown > doctor.md
```

Check `--help` first. Stable 1.0.1 does not include Doctor. [Doctor](packages/beauticode-desktop/README.md#doctor), `status` and `health` are read-only. `all install` skips missing clients. To remove one integration, run its host command, for example `beauticode-desktop cursor uninstall`.

## Security boundaries

* All injection uses a local debugging port on `127.0.0.1` or the official plugin interface; client binaries are never modified.
* Changes are validated before application and verified by reading them back afterward. Failures trigger automatic rollback, so a broken page is not left unnoticed.
* The daemon performs at most one controlled restart for a verified process that started less than 10 seconds ago. It does not restart indefinitely or touch unrelated processes.
* Imported media is read only from local files you explicitly select; control channels use random tokens.

## About local media

beautiCode only reads local images and videos you explicitly select. The project does not provide anime, movies, or other copyrighted content. Import only media you own or have the right to use, and follow local laws and copyright requirements.

---

## Why the name beautiCode?

Because coding tools do not have to be cold, uniform, and impersonal.

Some people like minimalist black. Some like rainy cities at night. Some like anime. Some like watching a familiar movie again during a long build.

Tools should help people get work done. But good tools should also let people bring themselves into their work.

> **We spend a lot of time facing code every day.
> beautiCode simply wants that time to feel more like life, rather than just waiting for a task to finish.**

---

## Acknowledgements

Special thanks to **OpenAI** for giving me six months of **ChatGPT Pro** so I can keep working on open-source projects.

Some of beautiCode's media processing ideas and implementation experience were informed by and adapted from:

* Codex Dream Skin

Support from LINUX DO: https://linux.do/

Gallery Window reference: https://github.com/Sui-IB/InternalBeyond

See `THIRD_PARTY_NOTICES.md` for the relevant open-source licenses, code sources, and modification notes.

beautiCode is an unofficial project and is not affiliated with or partnered with DeepSeek, OpenAI, Codex, ByteDance, Tencent, or other application vendors.

See `docs/` for integration details for each client: [`deepseek-harness.md`](docs/deepseek-harness.md), [`host-adapter-cursor-doubao.md`](docs/host-adapter-cursor-doubao.md), [`host-adapter-workbuddy.md`](docs/host-adapter-workbuddy.md).

---

## License

MIT

---

## Maintainers

* **[@starsstreaming](https://github.com/starsstreaming)** — Creator & Lead Maintainer
* **[@cangen185-sudo](https://github.com/cangen185-sudo)** — Core Maintainer (Doctor diagnostics, Theme Manager 2.0, cross-host reliability & QA)

## Contributors

Thank you to everyone who has contributed to beautiCode! [View contributions on GitHub](https://github.com/starsstreaming/beautiCode/graphs/contributors)

<table>
  <tr>
    <td align="center" width="180"><a href="https://github.com/starsstreaming"><img src="https://avatars.githubusercontent.com/u/232207448?s=144" width="72" height="72" alt=""><br><sub>@starsstreaming</sub></a></td>
    <td align="center" width="180"><a href="https://github.com/cangen185-sudo"><img src="https://avatars.githubusercontent.com/u/234582933?s=144" width="72" height="72" alt=""><br><sub>@cangen185-sudo</sub></a></td>
    <td align="center" width="180"><a href="https://github.com/zforcc"><img src="https://avatars.githubusercontent.com/u/116991753?s=144" width="72" height="72" alt=""><br><sub>@zforcc</sub></a></td>
  </tr>
  <tr>
    <td align="center" width="180"><a href="https://github.com/JackeryTU"><img src="https://avatars.githubusercontent.com/u/243411584?s=144" width="72" height="72" alt=""><br><sub>@JackeryTU</sub></a></td>
    <td align="center" width="180"><a href="https://github.com/lzb354411"><img src="https://avatars.githubusercontent.com/u/114680935?s=144" width="72" height="72" alt=""><br><sub>@lzb354411</sub></a></td>
    <td align="center" width="180"><a href="https://github.com/Knight-of-North"><img src="https://avatars.githubusercontent.com/u/271953697?s=144" width="72" height="72" alt=""><br><sub>@Knight-of-North</sub></a></td>
  </tr>
  <tr>
    <td align="center" width="180"><a href="https://github.com/Siyuan-Zhao770707"><img src="https://avatars.githubusercontent.com/u/223518102?s=144" width="72" height="72" alt=""><br><sub>@Siyuan-Zhao770707</sub></a></td>
    <td align="center" width="180"><a href="https://github.com/Ariestar"><img src="https://avatars.githubusercontent.com/u/47706741?s=144" width="72" height="72" alt=""><br><sub>@Ariestar</sub></a></td>
    <td align="center" width="180"><a href="https://github.com/anupamme"><img src="https://avatars.githubusercontent.com/u/667857?s=144" width="72" height="72" alt=""><br><sub>@anupamme</sub></a></td>
  </tr>
</table>
