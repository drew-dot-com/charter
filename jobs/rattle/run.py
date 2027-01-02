# Charter Rattle job. Input: env FILES (a JSON object of path -> text: one crate's src/, specs/, proofs/
# and lemmas/) and PROVE ("1" or "0").
# Output: /out/result.json { kind, prove, status, built, proved, exitCode, signal, timedOut, seconds, axioms,
# log, logTruncated, program, programBytes, run }, exit 0, whatever the crate did.
# On a bad input: /out/error.txt and exit 2.
#
# `proved: true` means Rattle's own build reported every proof checked. It is Rattle's word about the crate,
# not Charter's: Rattle is a research preview whose authors say not to verify untrusted code with it.
#
# The build runs through DRIVER, which the image supplies: `driver <crate dir> <prove|unproved> <out dir>`.
# It exits 0 only when the build passed, leaving <out dir>/program and, for a proof, <out dir>/axioms.
import base64
import json
import os
import re
import signal
import stat
import subprocess
import sys
import tempfile
import threading
import time

DRIVER = os.environ.get('CHARTER_RATTLE_DRIVER', '/opt/rattle/driver')
OUT_DIR = os.environ.get('CHARTER_OUT', '/out')
MAX_FILES = 64
MAX_INPUT_BYTES = 64 * 1024
MAX_LOG_BYTES = 256 * 1024
MAX_STREAM_BYTES = 64 * 1024
MAX_AXIOM_BYTES = 64 * 1024
# The host reads back at most 8 MiB of result.json, and base64 adds a third.
MAX_PROGRAM_BYTES = 4 * 1024 * 1024
RUN_SECONDS = 60
# The sandbox's own memory, /tmp included, as gVisor shows it. When a container reaches its limit the kernel kills all of
# it, this wrapper too, and the renter would get a paid job with no result: so what runs is stopped just short of that.
MEMINFO = os.environ.get('CHARTER_MEMINFO', '/proc/meminfo')
MEMORY_FLOOR_KIB = 256 * 1024
PATH = re.compile(
    r'(?:src/(?:[A-Za-z0-9_]+/){0,6}[A-Za-z0-9_]+\.(?:rt|rs)'
    r'|(?:specs|proofs|lemmas)/(?:[A-Za-z0-9_]+/){0,6}[A-Za-z0-9_]+\.antt)'
)


def fail(message):
    with open(os.path.join(OUT_DIR, 'error.txt'), 'w', encoding='utf-8') as f:
        f.write(str(message)[:4096])
    sys.exit(2)


def read_crate():
    raw = os.environ.get('FILES', '')
    if len(raw.encode('utf-8', errors='surrogatepass')) > MAX_INPUT_BYTES:
        fail(f'FILES is over {MAX_INPUT_BYTES} bytes')
    try:
        files = json.loads(raw)
    except ValueError:
        fail('FILES is not JSON')
    if not isinstance(files, dict) or not 1 <= len(files) <= MAX_FILES:
        fail(f'FILES must name 1 to {MAX_FILES} files')
    for path, text in files.items():
        # The door checked this too. A path is never trusted twice removed: it is about to be written.
        if not PATH.fullmatch(path) or not isinstance(text, str):
            fail(f'not a file this job takes: {path[:200]!r}')
    if sum(p in files for p in ('src/main.rt', 'src/main.rs')) != 1:
        fail('the crate needs one root: src/main.rt or src/main.rs')
    return files


def memory_kib():
    """(total, available), or None where the system does not say."""
    try:
        with open(MEMINFO, encoding='ascii') as f:
            kib = {k: int(v.split()[0]) for k, v in (line.split(':', 1) for line in f)}
        return kib['MemTotal'], kib['MemAvailable']
    except (OSError, ValueError, KeyError, IndexError):
        return None


def capture(argv, cwd, env, seconds, stdout_cap, stderr_cap=None):
    """Runs argv in its own process group. With no stderr_cap, stderr goes into stdout."""
    proc = subprocess.Popen(
        argv, cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT if stderr_cap is None else subprocess.PIPE, start_new_session=True,
    )

    def drain(stream, cap, sink):
        while True:
            chunk = stream.read1(64 * 1024)
            if not chunk:
                return
            room = cap - len(sink['kept'])
            sink['kept'] += chunk[:max(room, 0)]
            sink['cut'] = sink['cut'] or len(chunk) > room

    pipes = [(proc.stdout, stdout_cap)] + ([] if stderr_cap is None else [(proc.stderr, stderr_cap)])
    sinks = [{'kept': bytearray(), 'cut': False} for _ in pipes]
    threads = [threading.Thread(target=drain, args=(p, c, s), daemon=True) for (p, c), s in zip(pipes, sinks)]
    for t in threads:
        t.start()
    timed_out, full = False, None
    deadline = time.monotonic() + seconds
    while True:
        try:
            proc.wait(timeout=min(0.02, max(deadline - time.monotonic(), 0)))
            break
        except subprocess.TimeoutExpired:
            pass
        if time.monotonic() >= deadline:
            timed_out = True
            break
        memory = memory_kib()
        if memory and memory[1] < MEMORY_FLOOR_KIB:
            full = memory[0]
            break
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass
    proc.wait()
    for t in threads:
        t.join(timeout=5)
    streams = [(bytes(s['kept']).decode('utf-8', errors='replace'), s['cut']) for s in sinks]
    if full:
        text, cut = streams[-1]
        streams[-1] = (f'{text}\ncharter: stopped, out of memory: this job has {full // 1024} MiB, files under /tmp included\n', cut)
    return proc.returncode, timed_out, streams


def signal_name(code):
    if code >= 0:
        return None
    try:
        return signal.Signals(-code).name
    except ValueError:
        return f'SIG{-code}'


def read_regular(path, cap):
    """The file's first cap + 1 bytes, or None. Never through a symlink: the build shares this folder."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        return None
    with os.fdopen(fd, 'rb') as f:
        if not stat.S_ISREG(os.fstat(f.fileno()).st_mode):
            return None
        return f.read(cap + 1)


def main():
    files = read_crate()
    prove = os.environ.get('PROVE', '1') != '0'
    wall = int(os.environ.get('CHARTER_WALL_SECONDS', 3600))
    work = tempfile.mkdtemp(prefix='rattle-')
    crate, built_dir = os.path.join(work, 'crate'), os.path.join(work, 'built')
    os.mkdir(built_dir)
    for path, text in files.items():
        target = os.path.join(crate, path)
        os.makedirs(os.path.dirname(target), exist_ok=True)
        with open(target, 'x', encoding='utf-8') as f:
            f.write(text)

    # Nothing of the wrapper's own env reaches the build or the program.
    env = {'PATH': '/usr/local/bin:/usr/bin:/bin', 'HOME': work, 'TMPDIR': work, 'LANG': 'C.UTF-8'}
    started = time.monotonic()
    code, timed_out, [(log, log_cut)] = capture(
        [DRIVER, crate, 'prove' if prove else 'unproved', built_dir], crate, env, wall, MAX_LOG_BYTES)
    seconds = time.monotonic() - started

    program_path = os.path.join(built_dir, 'program')
    program = read_regular(program_path, MAX_PROGRAM_BYTES) if code == 0 else None
    built = program is not None
    axioms = read_regular(os.path.join(built_dir, 'axioms'), MAX_AXIOM_BYTES) if prove and built else None
    # A proof with no list of what it assumed is not reported as one.
    proved = prove and built and axioms is not None and len(axioms) <= MAX_AXIOM_BYTES
    result = {
        'kind': 'rattle',
        'prove': prove,
        'status': 'timed_out' if timed_out else 'failed' if not built else 'proved' if proved else 'built',
        'built': built,
        'proved': proved,
        'exitCode': code if code >= 0 else None,
        'signal': signal_name(code),
        'timedOut': timed_out,
        'seconds': round(seconds, 3),
        'axioms': axioms.decode('utf-8', errors='replace').splitlines() if proved else None,
        'log': log,
        'logTruncated': log_cut,
        'program': None,
        'programBytes': None,
        'run': None,
    }
    if built:
        result['programBytes'] = os.stat(program_path, follow_symlinks=False).st_size
        if len(program) <= MAX_PROGRAM_BYTES:
            result['program'] = base64.b64encode(program).decode('ascii')
        os.chmod(program_path, 0o500)
        try:
            code, timed_out, [(out, out_cut), (err, err_cut)] = capture(
                [program_path], work, env, min(RUN_SECONDS, wall), MAX_STREAM_BYTES, MAX_STREAM_BYTES)
            result['run'] = {
                'exitCode': code if code >= 0 else None, 'signal': signal_name(code), 'timedOut': timed_out,
                'stdout': out, 'stderr': err, 'stdoutTruncated': out_cut, 'stderrTruncated': err_cut,
            }
        except OSError as e:
            result['run'] = {'error': str(e)[:500]}

    tmp = os.path.join(OUT_DIR, 'result.json.tmp')
    # The program shares this folder's user and may have left something here; never follow it.
    try:
        os.unlink(tmp)
    except FileNotFoundError:
        pass
    with open(tmp, 'x', encoding='utf-8') as f:
        json.dump(result, f)
    os.replace(tmp, os.path.join(OUT_DIR, 'result.json'))


if __name__ == '__main__':
    try:
        main()
    except SystemExit:
        raise
    except BaseException as e:  # noqa: BLE001 - any wrapper failure is reported the same way
        fail(f'wrapper: {e!r}')
