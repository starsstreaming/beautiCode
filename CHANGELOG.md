# Changelog

## beauticode-desktop 1.1.0-rc.0 · local release candidate

- Add `themes` and `doctor --ui` CLI commands to the `beauticode-desktop` desktop aggregate package only. `beauticode-linux`, standalone `beauticode-dsh`, and stable `1.0.1` do not include them.
- Manage saved themes in a private loopback page via `beauticode-desktop themes manage --host <host>`. Search, tag, favorite, sort, batch-edit, and preview images and muted video. Bulk and library edits require a current revision.
- Relink a single missing local reference (`--file`) or remap relative paths to a new root (`--from` / `--to`) while keeping external files in place.
- Save persistent `snapshots/library-*` backups before Codex and DSH saved-library mutations (`edit`, `delete`, confirmed `relink`, confirmed `import`, confirmed `copy`, and confirmed `recover`). Codex and DSH `apply` uses only a temporary `snapshots/snap-*` active backup that is removed on success and provides no undo. Native `state.json` hosts separately write `state-backup-*.json` before writes. Add `themes recover` to restore deleted Codex and DSH saved themes.
- Export, import, and copy selected Codex and DeepSeek Harness themes. Export writes configuration only (`config.json`) by default. Pass `--media` explicitly for a portable archive or cross-host `copy`.
- View the existing six-host Doctor report on a read-only local page via `beauticode-desktop doctor --ui [--host <host>]`. Refresh the view and copy a redacted report. `--host` picks only the displayed theme library (default `codex`) while all six hosts are diagnosed. The standalone Doctor endpoint rejects writes.
- Guard playback updates against stale generations and samples. Suspend video in hidden windows or on low battery where supported.
- Add isolated browser performance measurements and offline rollback and recovery tooling (`scripts/rollback.mjs`).

This candidate is a local offline integration version alignment only. It makes no automatic upgrade, real-client validation claim, or npm publication step. See [upgrade and compatibility](docs/theme-manager.md) and [recovery](ROLLBACK.md).
