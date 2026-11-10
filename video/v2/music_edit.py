"""Builds video/v2/music-edit.wav from video/assets/clear-intent.mp3 by joining bar-aligned segments.
Source bars start at T0 + n * BAR (T0 = 1.724 s, BAR = 1.6 s, 150 BPM). Cuts sit on bar starts; each join
is a 15 ms equal-power crossfade that ends exactly on the bar line, so the incoming downbeat keeps full level.
Run with a Python that has numpy (ffmpeg decodes the mp3): python music_edit.py
"""
import subprocess, numpy as np, wave, os, json
HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(HERE, '..', 'assets', 'clear-intent.mp3')
OUT = os.path.join(HERE, '..', 'out', 'music-edit.wav')   # lossless master in out/ (git-ignored); music-edit.m4a beside this script is the kept copy
SR, T0, BAR = 44100, 1.724, 1.6
bar = lambda n: T0 + n * BAR
# (first source bar, end time in source seconds)
SEGMENTS = [
    (35, bar(37)),            # hook: big return hit, bars 35-36           -> video 0.0-3.2
    (15, bar(27)),            # second groove after the break, bars 15-26  -> video 3.2-22.4
    (34, bar(47) + 1.2),      # last breakdown bar (dip), big return 35-46, bar 47 with the last hit (77.324) + 0.8 s tail -> video 22.4-44.4
]
XF = 0.015
pcm = subprocess.run(['/usr/bin/ffmpeg', '-loglevel', 'error', '-i', SRC, '-f', 's16le', '-ac', '2', '-ar', str(SR), '-'], capture_output=True, check=True).stdout
x = np.frombuffer(pcm, dtype=np.int16).reshape(-1, 2).astype(np.float64) / 32768
S = lambda t: int(round(t * SR))
xf = S(XF); k = np.linspace(0, 1, xf)[:, None]
fo, fi = np.cos(k * np.pi / 2), np.sin(k * np.pi / 2)
out = np.zeros((0, 2)); joins = []
for i, (n, end) in enumerate(SEGMENTS):
    a, b = S(bar(n)), S(end)
    seg = x[a:b].copy()
    if i == 0:
        seg[:S(0.004)] *= np.linspace(0, 1, S(0.004))[:, None]      # 4 ms de-click at the very start
        out = seg
    else:
        joins.append(len(out) / SR)
        pre = x[a - xf:a]                                             # incoming audio just before its bar line
        out[-xf:] = out[-xf:] * fo + pre * fi                         # ends the outgoing bar with an equal-power fade
        out = np.concatenate([out, seg])
fl = S(0.30); out[-fl:] *= np.linspace(1, 0, fl)[:, None] ** 2         # short tail fade
with wave.open(OUT, 'wb') as w:
    w.setnchannels(2); w.setsampwidth(2); w.setframerate(SR)
    w.writeframes((np.clip(out, -1, 1) * 32767).astype(np.int16).tobytes())
print(json.dumps({'duration': len(out) / SR, 'joins': joins, 'segments': [(round(bar(n), 3), round(e, 3)) for n, e in SEGMENTS]}))
