# Alethio alpha preview video

A silent 1920x1080, 30 fps, 77.5 s product preview. Music is added later, so every scene change lands on a bar line of a fixed 96 BPM pulse (see `SCENES.md`).

## How it works

- `index.html` is the whole video. Its state is a pure function of time: `window.render(t)` (t in seconds) shows the right scene and sets every element from `t`. There are no timers and no running CSS animations (the status arc is rotated from `t` too).
- Tokens and component CSS are copied from `../site/index.html` (dark theme). If the landing page changes, re-copy those blocks.
- `render.cjs` steps `t` at 1/30 s, screenshots each frame with Playwright (1920x1080, deviceScaleFactor 1), pipes PNGs into `/usr/bin/ffmpeg`, and encodes H.264 yuv420p with `+faststart`. It also writes `out/poster.png`.
- Fonts (Instrument Sans, IBM Plex Mono) load from Google Fonts, so the machine needs network access to `fonts.googleapis.com`. The script waits for `document.fonts.ready` before the first frame.

## Render

```sh
cd video
node render.cjs                      # about 3 minutes; writes out/alethio-preview.mp4 and out/poster.png
node render.cjs --stills 12.4,39.5   # PNG stills at those times, for checking a scene
node render.cjs --frames 0-299 --out out/test.mp4   # part of the video
```

Requires Node with `playwright` resolvable (`require('playwright')`), an installed Chromium, and ffmpeg. The file is `.cjs` because the repository root is `"type": "module"`.

## Things you may want to change

- End-card date line: the constant `ALPHA_LINE` at the top of the script in `index.html` (currently "Alpha opening soon"). `END_URL` and `END_HANDLE` sit next to it.
- Tempo: `BPM` (96 gives exactly 75 frames per bar). Scene lengths are `bar` and `n` in each scene entry.
- Output is git-ignored (`video/out/`).
