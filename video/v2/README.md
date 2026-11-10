# Alethio preview, v2

A 44.4 s, 1920x1080, 30 fps cut built on a bar-aligned edit of "Clear Intent". It opens on the payoff (a phone approval, then four machines lighting up), shows the problem head-on, and ends abruptly on the track's last hit. `SCENES.md` has the shot table and the music edit. v1 (`../index.html`) is left untouched.

## Files

- `index.html`: the whole video. `window.render(t)` is a pure function of time. There are no timers, CSS transitions or running animations. A virtual camera (a transform on each shot's `.world`) does the push-ins and pull-backs. Whip pans use a directional SVG blur. The design-system CSS block is copied verbatim from `../index.html`, which copied it from `site/index.html`.
- `render.cjs`: steps t at 1/30 s, screenshots each frame with Playwright, and encodes H.264 yuv420p with `+faststart`. It then muxes the music and writes the poster.
- `music_edit.py`: builds the music edit from `../assets/clear-intent.mp3` (needs numpy and ffmpeg). It writes the lossless `../out/music-edit.wav`. `music-edit.m4a` here is a kept AAC copy, and the render uses it when the wav is missing.

## Render

```sh
cd video/v2
python music_edit.py              # optional: rebuilds ../out/music-edit.wav
node render.cjs                   # about 2 minutes
node render.cjs --stills 0,2.9,24.8   # PNG stills into ../out/v2-stills/
```

Outputs, all in the git-ignored `video/out/`: `alethio-v2.mp4` (with music), `alethio-v2-silent.mp4` and `alethio-v2-poster.png` (t = 2.9 s, the wall with "One tap.").

Fonts load from Google Fonts. `render.cjs` waits for them and stops if they did not load.

## Things you may want to change

- End-card date line: the `ALPHA_LINE` constant at the top of the script in `index.html`. `END_URL` and `END_HANDLE` sit next to it.
- Poster frame: `POSTER_T`.
- Timing: shots are declared with `shot(id, firstBar, endBar, ...)`. Inside a shot, `data-b` / `data-u` are local beats (0.4 s). If you change the music edit, keep the shots on 1.6 s bar lines and update `BLACK_AT` and `DURATION`.
