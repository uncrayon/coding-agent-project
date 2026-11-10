// Renders video/index.html frame by frame (t = i/30 s) with Playwright and encodes with ffmpeg.
// Usage: node render.cjs [--track soft-architecture|clear-intent] [--frames a-b] [--out file.mp4] [--stills t1,t2,...] [--no-audio]
// A full render writes out/alethio-preview-<track>-silent.mp4, then muxes assets/<track>.mp3 into out/alethio-preview-<track>.mp4.
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const OUT_DIR = path.join(__dirname, 'out');
const TRACK = opt('--track', 'soft-architecture');
const OUT = opt('--out', path.join(OUT_DIR, `alethio-preview-${TRACK}.mp4`));
const AUDIO = path.join(__dirname, 'assets', `${TRACK}.mp3`);
const SILENT = OUT.replace(/\.mp4$/, '-silent.mp4');
const POSTER_T = 12.4; // title scene, fully revealed
fs.mkdirSync(OUT_DIR, { recursive: true });

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 });
  await page.goto('file://' + path.join(__dirname, 'index.html') + '?track=' + encodeURIComponent(TRACK));
  await page.evaluate(async () => {
    const faces = ['400 20px "Instrument Sans"', '500 20px "Instrument Sans"', '600 20px "Instrument Sans"', '700 20px "Instrument Sans"',
      '400 20px "IBM Plex Mono"', '500 20px "IBM Plex Mono"', '600 20px "IBM Plex Mono"'];
    await Promise.all(faces.map(f => document.fonts.load(f)));
    await document.fonts.ready;
  });
  const meta = await page.evaluate(() => ({ fps: window.__meta.FPS, dur: window.__meta.DURATION }));

  const stills = opt('--stills', null);
  if (stills) {
    for (const t of stills.split(',').map(Number)) {
      await page.evaluate(t => window.render(t), t);
      await page.screenshot({ path: path.join(OUT_DIR, `still-${t.toFixed(2)}.png`) });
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
  if (f0 === 0) { await page.evaluate(t => window.render(t), POSTER_T); await page.screenshot({ path: path.join(OUT_DIR, 'poster.png') }); }
  await browser.close();
  const full = f0 === 0 && f1 === total - 1;
  if (full && !args.includes('--no-audio') && fs.existsSync(AUDIO)) {
    const fadeAt = (meta.dur - 0.4).toFixed(3);
    const mux = spawn('/usr/bin/ffmpeg', ['-y', '-loglevel', 'error', '-i', SILENT, '-i', AUDIO, '-map', '0:v', '-map', '1:a',
      '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-af', `afade=t=out:st=${fadeAt}:d=0.4`, '-t', meta.dur.toFixed(3), '-movflags', '+faststart', OUT],
      { stdio: 'inherit' });
    await new Promise(r => mux.on('close', r));
    console.log('wrote', OUT, '(with music)');
  } else console.log('wrote', SILENT);
})();
