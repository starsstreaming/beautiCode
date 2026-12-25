# Changelog

## beauticode-desktop 1.1.0-rc.0 · local release candidate

- Add `themes` and `doctor --ui` CLI commands to the `beauticode-desktop` desktop aggregate package only. `beauticode-linux`, standalone `beauticode-dsh`, and stable `1.0.1` do not include them.
- Manage saved themes in a private loopback page via `beauticode-desktop themes manage --host <host>`. Search, tag, favorite, sort, batch-edit, and preview images and muted video. Bulk and library edits require a current revision.
- Relink a single missing local reference (`--file`) or remap relative paths to a new root (`--from` / `--to`) while keeping external files in place.
- Stop creating automatic saved-library snapshots and native state backups on each write. Existing backups remain untouched. Use `themes recover` to restore deleted Codex and DSH themes from older snapshots. The temporary rollback for a failed background switch is unchanged.
- Export, import, and copy selected Codex and DeepSeek Harness themes. Export writes configuration only (`config.json`) by default. Pass `--media` explicitly for a portable archive or cross-host `copy`.
- View the existing six-host Doctor report on a read-only local page via `beauticode-desktop doctor --ui [--host <host>]`. Refresh the view and copy a redacted report. `--host` picks only the displayed theme library (default `codex`) while all six hosts are diagnosed. The standalone Doctor endpoint rejects writes.
- Guard playback updates against stale generations and samples. Suspend video in hidden windows or on low battery where supported.
- Add isolated browser performance measurements and offline rollback and recovery tooling (`scripts/rollback.mjs`).

This candidate is a local offline integration version alignment only. It makes no automatic upgrade, real-client validation claim, or npm publication step. See [upgrade and compatibility](docs/theme-manager.md) and [recovery](ROLLBACK.md).
