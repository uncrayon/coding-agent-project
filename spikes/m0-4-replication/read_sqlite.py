import glob, hashlib, json, os, sqlite3, sys

out = {}
for path in glob.glob(os.path.join(sys.argv[1], '*', 'm0-4-session', '*.sqlite')):
    if os.path.basename(path) == 'metadata.sqlite':
        continue
    db = sqlite3.connect(path)
    state = json.loads(db.execute("SELECT v FROM meta WHERE k = 'state'").fetchone()[0])
    text = ''.join(f'{s}|{e}|{ts}|{t}|{eid}|{p}\n' for s, e, ts, t, p, eid in
                   db.execute('SELECT seq, epoch, ts, type, payload, eid FROM events ORDER BY seq'))
    out.setdefault(state['session'], {})[state['node']] = hashlib.sha256(text.encode()).hexdigest()
    db.close()
print(json.dumps(out))
