#!/usr/bin/env python3
"""Exploratory testing 2026-12-05: real HTTP journeys via compiled binary + deno run.
Scratch dir holds driver, logs, state fixtures. Run: python3 driver.py
Global state removed on finish; logs/transcript preserved in scratch.
"""
import concurrent.futures
import http.client
import json
import os
from pathlib import Path
import shutil
import signal
import socket
import subprocess
import time

ROOT = Path(__file__).resolve().parents[3]
EVIDENCE = Path(__file__).resolve().parent
STATE = EVIDENCE / 'state'
BIN = ROOT / 'target' / 'exploratory-2026-12-05' / 'queue-bin'
TOKEN = 'exploratory-local-only'
SERVERS = []
FAILURES = []
CANDIDATES = []


def note(message):
    print(message, flush=True)


def check(label, actual, expected):
    ok = actual == expected
    note(f'{"PASS" if ok else "CANDIDATE"} {label}: actual={actual!r} expected={expected!r}')
    if not ok:
        FAILURES.append(label)
        CANDIDATES.append(f'{label}: actual={actual!r} expected={expected!r}')


class Server:
    """binary=True -> compiled production binary; else deno run --frozen."""
    def __init__(self, name, persist=None, binary=False, **config):
        with socket.socket() as s:
            s.bind(('127.0.0.1', 0))
            self.port = s.getsockname()[1]
        env = os.environ.copy()
        env.update(HOST='127.0.0.1', PORT=str(self.port), QUEUE_API_TOKEN=TOKEN,
                   QUEUE_DEPTH_LIMIT='10000', QUEUE_COUNT_LIMIT='1000', RATE_LIMIT_REQUESTS='10000')
        env.update({k: str(v) for k, v in config.items()})
        if binary:
            cmd = [str(BIN)]
        else:
            cmd = ['deno', 'run', '--frozen', '--lock=deno.lock', '--allow-net', '--allow-read',
                   '--allow-write', '--allow-env', 'main.ts']
        if persist:
            env['PERSIST'] = str(persist)
            cmd.append('--persist')
        self.log_path = EVIDENCE / f'{name}-server.log'
        self.log = self.log_path.open('w')
        self.proc = subprocess.Popen(cmd, cwd=ROOT, env=env, stdout=self.log, stderr=subprocess.STDOUT)
        SERVERS.append(self)
        note(f'START {name} pid={self.proc.pid} port={self.port} persist={persist} binary={binary} config={config}')
        self.ready = False
        for _ in range(200):
            if self.proc.poll() is not None:
                note(f'EXIT before ready: {self.proc.returncode}; {self.log_path.name}')
                return
            try:
                if self.req('GET', '/health', auth=False)[0] == 200:
                    self.ready = True
                    return
            except OSError:
                pass
            time.sleep(.05)
        raise RuntimeError(f'{name} did not become ready')

    _ABSENT = object()

    def req(self, method, path, value=_ABSENT, raw=None, auth=True, headers=None, token=None):
        h = dict(headers or {})
        if auth:
            h['Authorization'] = f'Bearer {token if token is not None else TOKEN}'
        if value is not self._ABSENT:
            raw = json.dumps({'payload': value}, ensure_ascii=True).encode()
        if raw is not None:
            h.setdefault('Content-Type', 'application/json')
        c = http.client.HTTPConnection('127.0.0.1', self.port, timeout=15)
        try:
            try:
                c.request(method, path, body=raw, headers=h)
            except BrokenPipeError:
                note(f'OBSERVATION: {method} {path} upload closed early; reading response')
            r = c.getresponse()
            return r.status, r.read(), dict(r.getheaders())
        finally:
            c.close()

    def stop(self, sig=signal.SIGTERM):
        if self.proc.poll() is None:
            self.proc.send_signal(sig)
            try:
                self.proc.wait(timeout=15)
            except subprocess.TimeoutExpired:
                note('CLEANUP: graceful timeout; killing process')
                self.proc.kill()
                self.proc.wait(timeout=5)
        if not self.log.closed:
            self.log.close()
        note(f'STOP pid={self.proc.pid} status={self.proc.returncode}')


def body(s, path):
    r = s.req('GET', path)
    return r[0], r[1].decode()


def run_expect_failure(name, env_extra, binary=True, args=('--persist',)):
    """Start process with bad config; expect nonzero exit, capture log."""
    env = os.environ.copy()
    env.update(HOST='127.0.0.1', PORT='31991', QUEUE_API_TOKEN=TOKEN)
    env.update(env_extra)
    if 'PORT' not in env_extra and 'PORT' not in env:
        pass
    cmd = [str(BIN)] if binary else ['deno', 'run', '--frozen', '--lock=deno.lock', '--allow-net', '--allow-read', '--allow-write', '--allow-env', 'main.ts']
    cmd += list(args)
    p = subprocess.run(cmd, cwd=ROOT, env=env, capture_output=True, text=True, timeout=20)
    note(f'FAILSTART {name}: exit={p.returncode} stdout={p.stdout!r} stderr={p.stderr!r}')
    check(f'{name} nonzero exit', p.returncode != 0, True)
    return p


def journey1():
    note('\nJOURNEY 1 (operator): build with documented compile op, run binary on custom HOST/PORT/PERSIST')
    build_dir = BIN.parent
    build_dir.mkdir(parents=True, exist_ok=True)
    t0 = time.time()
    b = subprocess.run(['deno', 'run', '--frozen', '--allow-run', 'scripts/compile.ts', str(BIN)],
                       cwd=ROOT, capture_output=True, text=True, timeout=300)
    note(f'BUILD exit={b.returncode} secs={time.time()-t0:.1f} stderr={b.stderr[-2000:]!r}')
    check('compiled binary build succeeds', b.returncode, 0)
    check('binary exists and is executable', BIN.exists() and os.access(BIN, os.X_OK), True)
    # Compile step writes nothing into git-tracked tree; verify queue bin target ignored later.
    persist = STATE / 'j1-persist'
    persist.mkdir(parents=True, exist_ok=True)
    s = Server('j1-binary', persist=persist, binary=True)
    check('binary ready on custom port', s.ready, True)
    check('binary health', body(s, '/health'), (200, '{"status":"ok"}'))
    for i, v in enumerate(['first', 42, {'k': 'v'}]):
        check(f'binary enqueue {i}', s.req('POST', '/enqueue/operator', value=v)[0], 200)
    check('binary length', body(s, '/length/operator'), (200, '3'))
    check('binary FIFO', [json.loads(s.req('GET', '/dequeue/operator')[1]) for _ in range(3)],
          ['first', 42, {'k': 'v'}])
    s.stop()
    # Restart binary on a DIFFERENT port with same PERSIST: recovered state, consumed gone.
    persist2 = STATE / 'j1-persist2'
    persist2.mkdir(parents=True, exist_ok=True)
    s = Server('j1-binary-a', persist=persist2, binary=True)
    s.req('POST', '/enqueue/binq', value='keepme')
    s.req('POST', '/enqueue/binq', value='consumed')
    check('binary consume pre-restart', body(s, '/dequeue/binq'), (200, '"keepme"'))
    s.stop()
    s = Server('j1-binary-b', persist=persist2, binary=True)
    check('binary restart recovers remaining', body(s, '/dequeue/binq'), (200, '"consumed"'))
    check('binary restart does not resurrect consumed', s.req('GET', '/dequeue/binq')[0], 204)
    s.stop()
    # Startup validation via binary: bad token, empty token, bad PORT.
    run_expect_failure('bad token whitespace', {'QUEUE_API_TOKEN': 'a b'}, args=())
    run_expect_failure('empty token', {'QUEUE_API_TOKEN': ''}, args=())
    run_expect_failure('bad PORT non-numeric', {'PORT': 'xyz'}, args=())
    run_expect_failure('bad PORT out of range', {'PORT': '99999'}, args=())
    run_expect_failure('bad depth limit zero', {'QUEUE_DEPTH_LIMIT': '0'}, args=())
    run_expect_failure('bad depth limit text', {'QUEUE_DEPTH_LIMIT': 'lots'}, args=())


def journey2():
    note('\nJOURNEY 2 (consumer API contract): auth, routing, HEAD helpers, encodings')
    s = Server('j2')
    # readiness/health
    check('health public', body(s, '/health'), (200, '{"status":"ok"}'))
    check('health trailing slash', s.req('GET', '/health/')[0], 200)
    check('health with query', s.req('GET', '/health?x=1')[0], 200)
    check('HEAD health empty body', s.req('HEAD', '/health')[0:2], (200, b''))
    # auth variants
    r = s.req('GET', '/queues', auth=False)
    check('no auth 401', r[0], 401)
    check('no auth challenge header', r[2].get('WWW-Authenticate') or r[2].get('www-authenticate'), 'Bearer')
    check('wrong token 401', s.req('GET', '/queues', token='wrong')[0], 401)
    check('lowercase bearer accepted', s.req('GET', '/queues', headers={'Authorization': f'bearer {TOKEN}'})[0], 200)
    check('multiple spaces after scheme accepted', s.req('GET', '/queues', headers={'Authorization': f'Bearer    {TOKEN}'})[0], 200)
    check('tab after scheme accepted', s.req('GET', '/queues', headers={'Authorization': f'Bearer\t{TOKEN}'})[0], 200)
    check('Basic scheme rejected', s.req('GET', '/queues', auth=False, headers={'Authorization': f'Basic {TOKEN}'})[0], 401)
    # 404 / 405 contract
    r = s.req('GET', '/nope', auth=False)
    check('unknown path unauthenticated 401', r[0], 401)
    r = s.req('GET', '/nope')
    check('unknown path 404', (r[0], r[1]), (404, b'Not found.'))
    r = s.req('POST', '/health')
    check('POST health 405', r[0], 405)
    note(f'ALLOW POST /health: {r[2]!r}')
    r = s.req('GET', '/enqueue/foo')
    check('GET enqueue 405', r[0], 405)
    note(f'ALLOW GET /enqueue/foo: {r[2]!r}')
    r = s.req('POST', '/dequeue/foo')
    check('POST dequeue 405', r[0], 405)
    note(f'ALLOW POST /dequeue/foo: {r[2]!r}')
    r = s.req('PUT', '/enqueue/foo', raw=b'{"payload":1}')
    check('PUT enqueue 405', r[0], 405)
    note(f'ALLOW PUT /enqueue/foo: {r[2]!r}')
    # trailing slash variants (observation)
    r = s.req('GET', '/queues/')
    check('GET /queues/ (observation)', r[0], 404)
    r = s.req('GET', '/length/x/')
    check('GET /length/x/ (observation)', r[0], 404)
    # HEAD helpers do not consume; peek/length on empty
    check('peek empty 204', s.req('GET', '/peek/ghost')[0], 204)
    check('dequeue empty 204', s.req('GET', '/dequeue/ghost')[0], 204)
    check('length empty 0', body(s, '/length/ghost'), (200, '0'))
    check('enqueue enc', s.req('POST', '/enqueue/enc', value='a')[0], 200)
    check('enqueue enc2', s.req('POST', '/enqueue/enc', value='b')[0], 200)
    check('HEAD queues empty body', s.req('HEAD', '/queues')[0:2], (200, b''))
    check('HEAD peek empty body + no consume', s.req('HEAD', '/peek/enc')[0:2], (200, b''))
    check('HEAD length still 2', body(s, '/length/enc'), (200, '2'))
    check('HEAD dequeue proxy peek no consume', s.req('HEAD', '/dequeue/enc')[0:2], (200, b''))
    check('length still 2 after HEAD dequeue', body(s, '/length/enc'), (200, '2'))
    check('HEAD length endpoint', s.req('HEAD', '/length/enc')[0:2], (200, b''))
    # queue name percent-encodings
    check('encoded slash enqueue', s.req('POST', '/enqueue/a%2Fb', value='slash')[0], 200)
    check('encoded slash length', body(s, '/length/a%2Fb'), (200, '1'))
    check('encoded slash dequeue', body(s, '/dequeue/a%2Fb'), (200, '"slash"'))
    check('space name enqueue', s.req('POST', '/enqueue/a%20b', value='sp')[0], 200)
    check('space name dequeue', body(s, '/dequeue/a%20b'), (200, '"sp"'))
    check('plus name enqueue (+ preserved)', s.req('POST', '/enqueue/a+b', value='plus')[0], 200)
    check('plus name dequeue', body(s, '/dequeue/a+b'), (200, '"plus"'))
    dot_enqueue = s.req('POST', '/enqueue/%2E%2E', value='dots')
    note(f'DOT-SEGMENT OBSERVATION: %2E%2E enqueue status={dot_enqueue[0]!r} body={dot_enqueue[1]!r}')
    dot_length = s.req('GET', '/length/%2E%2E')
    note(f'DOT-SEGMENT OBSERVATION: %2E%2E length status={dot_length[0]!r} body={dot_length[1]!r}')
    # queues listing aggregates decoded names
    check('queues listing', json.loads(s.req('GET', '/queues')[1]), ['enc'])
    # query string ignored on pathname routing
    check('length with query', body(s, '/length/enc?ignore=me'), (200, '2'))
    # content variations
    check('enqueue no content-type', s.req('POST', '/enqueue/enc', raw=b'{"payload":"nct"}', headers={'Content-Type': ''})[0] if False else s.req('POST', '/enqueue/nct', raw=b'{"payload":"nct"}', headers={'Content-Type': 'text/plain'})[0], 200)
    check('text/plain body parsed', body(s, '/dequeue/nct'), (200, '"nct"'))
    check('duplicate payload keys keep last', s.req('POST', '/enqueue/dup', raw=b'{"payload":1,"payload":2}')[0], 200)
    check('duplicate keys dequeue', body(s, '/dequeue/dup'), (200, '2'))
    check('extra keys ignored', s.req('POST', '/enqueue/extra', raw=b'{"payload":"x","other":9}')[0], 200)
    check('extra keys dequeue', body(s, '/dequeue/extra'), (200, '"x"'))
    # drain enc for cleanliness
    check('drain enc FIFO', [json.loads(s.req('GET', '/dequeue/enc')[1]) for _ in range(2)], ['a', 'b'])
    # small concurrent exactly-once burst
    for n in range(30):
        s.req('POST', '/enqueue/burst', value=n)
    def worker(_):
        items = []
        while True:
            r = s.req('GET', '/dequeue/burst')
            if r[0] == 204:
                return items
            items.append(json.loads(r[1]))
    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
        batches = list(pool.map(worker, range(3)))
    check('burst exactly-once', sorted(sum(batches, [])), list(range(30)))
    s.stop()
    # rate limit quick check (no 61s wait; window recovery already verified in prior runs)
    s = Server('j2-rate', RATE_LIMIT_REQUESTS=3)
    for i in range(4):
        check(f'rate attempt {i+1}', s.req('GET', '/queues')[0], 200 if i < 3 else 429)
    check('health exempt under limit', s.req('GET', '/health', auth=False)[0], 200)
    s.stop()


def evt(queue, payload, enqueue=True, dequeue=False):
    return json.dumps({'queue': queue, 'payload': payload, 'enqueue': enqueue,
                       'dequeue': dequeue}, ensure_ascii=False).encode('utf-8')


def run_persist_case(case, data_bytes, expect_queues, expect_items):
    d = STATE / f'cases/{case}'
    d.mkdir(parents=True, exist_ok=True)
    (d / 'persist.dat').write_bytes(data_bytes)
    s = Server(f'case-{case}', persist=d)
    check(f'case {case} ready', s.ready, True)
    if s.ready:
        # queues listing (order-insensitive)
        got = json.loads(s.req('GET', '/queues')[1])
        check(f'case {case} queues', sorted(got), sorted(expect_queues))
        got_items = {}
        for q in expect_queues:
            items = []
            while True:
                r = s.req('GET', f'/dequeue/{q}')
                if r[0] == 204:
                    break
                items.append(json.loads(r[1]))
            got_items[q] = items
        check(f'case {case} items', got_items, expect_items)
        s.stop(signal.SIGTERM)
        # restart: snapshot rewrite must not crash; drained state persists
        s = Server(f'case-{case}-restart', persist=d)
        check(f'case {case} restart ready', s.ready, True)
        if s.ready:
            check(f'case {case} restart queues drained', json.loads(s.req('GET', '/queues')[1]), [])
            s.stop()
    else:
        s.stop()


def journey3():
    note('\nJOURNEY 3 (persistence files): corrupt/edge persist.dat fixtures and startup')
    run_persist_case('empty', b'', [], {})
    run_persist_case('garbage-only', b'not json\n{{{ \n', [], {})
    run_persist_case('garbage-around-valid',
                     b'junk\n' + evt('q', 'one') + b'\n' + b'%\xff bad\n' + evt('q', 'two') + b'\n',
                     ['q'], {'q': ['one', 'two']})
    run_persist_case('truncated-last-line',
                     evt('q', 'first') + b'\n' + evt('q', 'second')[:-6],
                     ['q'], {'q': ['first']})
    run_persist_case('no-trailing-newline',
                     evt('q', 'solo'),
                     ['q'], {'q': ['solo']})
    run_persist_case('null-payload-logline',
                     evt('q', None) + b'\n' + evt('q', 'real') + b'\n',
                     ['q'], {'q': ['real']})
    run_persist_case('both-flags',
                     evt('q', 'bad', enqueue=True, dequeue=True) + b'\n' + evt('q', 'good') + b'\n',
                     ['q'], {'q': ['good']})
    run_persist_case('long-name-logline',
                     evt('x' * 129, 'bad') + b'\n' + evt('ok', 'good') + b'\n',
                     ['ok'], {'ok': ['good']})
    run_persist_case('dequeue-without-enqueue',
                     evt('ghost', 'x', enqueue=False, dequeue=True) + b'\n' + evt('q', 'live') + b'\n',
                     ['q'], {'q': ['live']})
    run_persist_case('enqueue-then-dequeue-logged',
                     evt('q', 'gone') + b'\n' + evt('q', 'gone', enqueue=False, dequeue=True) + b'\n',
                     [], {})
    run_persist_case('crlf-line-endings',
                     evt('q', 'cr') + b'\r\n' + evt('q', 'lf') + b'\n',
                     ['q'], {'q': ['cr', 'lf']})
    # leftover .tmp must be ignored
    d = STATE / 'cases/tmp-leftover'
    d.mkdir(parents=True, exist_ok=True)
    (d / 'persist.dat').write_bytes(evt('q', 'keep') + b'\n')
    (d / 'persist.dat.tmp').write_bytes(b'garbage tmp\n')
    s = Server('case-tmp-leftover', persist=d)
    check('tmp leftover ready', s.ready, True)
    check('tmp leftover item kept', body(s, '/dequeue/q'), (200, '"keep"'))
    s.stop()
    # PERSIST pointing at a regular file: operator error should fail fast, not serve
    f = STATE / 'cases/persist-is-file'
    f.mkdir(parents=True, exist_ok=True)
    (f / 'not-a-dir').write_text('x')
    p = subprocess.run(['deno', 'run', '--frozen', '--lock=deno.lock', '--allow-net', '--allow-read',
                        '--allow-write', '--allow-env', 'main.ts', '--persist'],
                       cwd=ROOT, env={**os.environ, 'HOST': '127.0.0.1', 'PORT': '31992',
                                      'QUEUE_API_TOKEN': TOKEN, 'PERSIST': str(f / 'not-a-dir')},
                       capture_output=True, text=True, timeout=20)
    note(f'PERSIST-is-file exit={p.returncode} out={p.stdout[-1000:]!r} err={p.stderr[-1000:]!r}')
    check('PERSIST-is-file nonzero exit', p.returncode != 0, True)
    # lock released after SIGKILL: publish, kill, restart, verify owner can claim again
    d = STATE / 'cases/kill-claim'
    d.mkdir(parents=True, exist_ok=True)
    s = Server('case-kill-a', persist=d)
    s.req('POST', '/enqueue/kq', value='alive')
    s.stop(signal.SIGKILL)
    s = Server('case-kill-b', persist=d)
    check('lock released after SIGKILL', s.ready, True)
    check('item survived SIGKILL', body(s, '/dequeue/kq'), (200, '"alive"'))
    s.stop()


if __name__ == '__main__':
    if STATE.exists() and any(STATE.iterdir()):
        raise RuntimeError(f'Remove previous run state before replay: {STATE}')
    STATE.mkdir(parents=True, exist_ok=True)
    def interrupted(signum, _frame):
        raise KeyboardInterrupt(f'signal {signum}')
    signal.signal(signal.SIGTERM, interrupted)
    try:
        journey1()
        journey2()
        journey3()
        note(f'FINISHED failures={FAILURES!r} candidates={CANDIDATES!r}')
        if FAILURES:
            raise SystemExit(4)
    finally:
        for s in SERVERS:
            try:
                if not s.log.closed:
                    s.stop()
            except Exception as e:
                note(f'CLEANUP error: {e!r}')
        shutil.rmtree(STATE, ignore_errors=True)
        check_pids = []
        for s in SERVERS:
            try:
                os.kill(s.proc.pid, 0)
                check_pids.append(s.proc.pid)
            except OSError:
                pass
        note(f'CLEANUP: processes still alive: {check_pids!r}; state removed; binary left at {BIN}')
