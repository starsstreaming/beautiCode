# Wallpaper benchmark

Run from the checkout being measured. Use Node 24 (native TypeScript loading),
Playwright and installed Edge. The script imports the current Codex adapter
source directly, so there is no build or running app to refresh. It uses a
minimal dark host DOM, the existing moving-pattern WebM test fixture, a static
SVG, and two generated clips. Browser contexts are ephemeral and offline.

For comparison with the round 2 baseline, keep the same Edge version,
machine, power mode and foreground workload. Use an isolated TEMP and the
same Playwright module as the browser tests. If Edge channel discovery fails,
set `BEAUTICODE_EDGE_EXECUTABLE` to the installed msedge.exe. No installation
or configuration changes are needed.

```powershell
# In the integrated checkout, with TEMP, TMP and BEAUTICODE_PLAYWRIGHT_MODULE set
node scripts/benchmark-themes.mjs --recorder --cycles 30 --ms 3000 --out themes-integrated.json
Get-Content -Raw (Join-Path $env:TEMP 'themes-integrated.json') | ConvertFrom-Json | Select-Object -ExpandProperty latency
```

The output filename is relative to TEMP and must be new. Without options the
script measures 10 cycles and 2500 ms per sample, writing themes-baseline.json.
The default generator uses FFmpeg (or `FFMPEG` executable path) with libx264
testsrc2, 30 fps, 3 seconds. The baseline used `--recorder` for a separate
headless Edge process recording a moving canvas to VP8 WebM at up to 30 fps.
The actual frame rate and file sizes can vary. Compare runs using the same
generator and check frame counts. Clips are removed on exit. Resolution refers
to decoded video, verified during attachment, with a 1280×720 CSS viewport.

## Reading the JSON

- Each cycle switches from the fixture to a static image, a 1080p file via the
  renderer file input, then the fixture again (video handoff). Times include
  Playwright transport, injection and readiness checks. Video must be playing
  with a positive timestamp. Resume measures native play through the next
  video frame callback. Summaries use nearest-rank percentiles.
- After 300 ms settling, each sample reports deltas over the measured interval.
  CPU is the sum of Edge process CPU-time deltas from CDP, normalized to one
  logical core (can exceed 100%). Processes that exit during a sample are
  missed. GPU process CPU time does not measure GPU utilization. Per-window
  taskMs measures renderer task time. Frames are total video frames, including
  dropped frames, from getVideoPlaybackQuality.
- heapBytes is JS heap usage, excluding native decoder buffers and GPU memory.
  clean, warm, checkpoints and teardown use forced GC. Compare checkpoints
  with each other after the first file attachment. CDP jsEventListeners and
  node counts include browser automation overhead. The listeners breakdown
  covers live window, document and video targets. Blob URL counts track
  create/revoke calls. Disposal is measured before closing the windows.
- Effects use the renderer's 8 px blur CSS controls and dim API at 0.55.
  Two distinct headless window IDs are required. Hidden state is simulated on
  the second document with visibility properties and a visibilitychange event,
  then restored. This tests renderer policy only. OS occlusion, background
  throttling, GPU load, resident memory and real desktop clients are untested.
- Treat a single run as a baseline observation. Repeat under comparable load
  before attributing differences to an integrated change.
