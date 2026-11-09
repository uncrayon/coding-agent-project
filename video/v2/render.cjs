// Renders video/v2/index.html frame by frame (t = i/30 s) with Playwright and encodes with ffmpeg.
// Usage: node render.cjs [--frames a-b] [--stills t1,t2,...] [--no-audio]
// A full render writes ../out/alethio-v2-silent.mp4, muxes the music edit into ../out/alethio-v2.mp4, and writes ../out/alethio-v2-poster.png.
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const OUT_DIR = path.join(__dirname, '..', 'out');
const OUT = path.join(OUT_DIR, 'alethio-v2.mp4');
const SILENT = path.join(OUT_DIR, 'alethio-v2-silent.mp4');
const POSTER = path.join(OUT_DIR, 'alethio-v2-poster.png');
// lossless master from music_edit.py if present, else the kept AAC copy
const AUDIO = [path.join(OUT_DIR, 'music-edit.wav'), path.join(__dirname, 'music-edit.m4a')].find(f => fs.existsSync(f));
fs.mkdirSync(OUT_DIR, { recursive: true });

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 });
  await page.goto('file://' + path.join(__dirname, 'index.html'));
  await page.evaluate(async () => {
    const faces = ['400 20px "Instrument Sans"', '500 20px "Instrument Sans"', '600 20px "Instrument Sans"', '700 20px "Instrument Sans"',
      '400 20px "IBM Plex Mono"', '500 20px "IBM Plex Mono"', '600 20px "IBM Plex Mono"'];
    await Promise.all(faces.map(f => document.fonts.load(f)));
    await document.fonts.ready;
    if (!document.fonts.check('600 20px "Instrument Sans"') || !document.fonts.check('400 20px "IBM Plex Mono"')) throw new Error('fonts did not load');
  });
  const meta = await page.evaluate(() => ({ fps: window.__meta.FPS, dur: window.__meta.DURATION, poster: window.__meta.POSTER_T }));

  const stills = opt('--stills', null);
  if (stills) {
    const dir = opt('--dir', path.join(OUT_DIR, 'v2-stills')); fs.mkdirSync(dir, { recursive: true });
    for (const t of stills.split(',').map(Number)) {
      await page.evaluate(t => window.render(t), t);
      await page.screenshot({ path: path.join(dir, `t${t.toFixed(3)}.png`) });
    }
    await browser.close(); return;
  }

  const total = Math.round(meta.dur * meta.fps);
  const [f0, f1] = opt('--frames', `0-${total - 1}`).split('-').map(Number);
  const ff = spawn('/usr/bin/ffmpeg', ['-y', '-loglevel', 'error', '-f', 'image2pipe', '-framerate', String(meta.fps), '-c:v', 'png', '-i', '-',
    '-an', '-vf', 'scale=out_color_matrix=bt709:out_range=tv,format=yuv420p', '-c:v', 'libx264', '-preset', 'slow', '-crf', '14', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv', '-r', String(meta.fps), '-movflags', '+faststart', SILENT], { stdio: ['pipe', 'inherit', 'inherit'] });
  const done = new Promise(r => ff.on('close', r));
  for (let i = f0; i <= f1; i++) {
    await page.evaluate(t => window.render(t), i / meta.fps);
    const png = await page.screenshot({ type: 'png' });
    if (!ff.stdin.write(png)) await new Promise(r => ff.stdin.once('drain', r));
    if (i % 150 === 0) console.log('frame', i, '/', total);
  }
  ff.stdin.end(); await done;
  if (f0 === 0) { await page.evaluate(t => window.render(t), meta.poster); await page.screenshot({ path: POSTER }); }
  await browser.close();
  const full = f0 === 0 && f1 === total - 1;
  if (full && !args.includes('--no-audio') && AUDIO) {
    // the edit already ends with its own short tail fade; the video cuts to black on the last hit
    const mux = spawn('/usr/bin/ffmpeg', ['-y', '-loglevel', 'error', '-i', SILENT, '-i', AUDIO, '-map', '0:v', '-map', '1:a',
      '-c:v', 'copy', '-c:a', 'aac', '-b:a', '256k', '-t', meta.dur.toFixed(3), '-movflags', '+faststart', OUT], { stdio: 'inherit' });
    await new Promise(r => mux.on('close', r));
    console.log('wrote', OUT, '(with music from', path.basename(AUDIO) + ')');
  } else console.log('wrote', SILENT);
})();
