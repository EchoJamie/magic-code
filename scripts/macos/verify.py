#!/usr/bin/env python3
"""Isolated native App lifecycle, unconditional launchd cleanup, and leak checks.

Never launches Terminal, sends real notifications, or touches real ~/.magic / user Engine.
"""
import argparse
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import plistlib
import pwd
import re
import selectors
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import uuid

_ENGINE_LABEL_PREFIX = 'com.magiccode.engine.'
_ISOLATED_PREFIXES = ('magic-system-test-', 'magic-probe-')
_MACOS_TEST_TEMP_MARKERS = (
    '/private/tmp/magic-system-test-',
    '/tmp/magic-system-test-',
    '/private/tmp/magic-probe-',
    '/tmp/magic-probe-',
    '/private/tmp/native-test-',
    '/tmp/native-test-',
)
_SIGNAL_HANDLERS_INSTALLED = False


def service_label(home):
    digest = hashlib.sha256(str(Path(home).resolve()).encode('utf-8')).hexdigest()[:10]
    return f'{_ENGINE_LABEL_PREFIX}{digest}'


def _is_isolated_temp_dir(path):
    resolved = Path(path).resolve()
    allowed_parents = {Path('/private/tmp'), Path(tempfile.gettempdir()).resolve()}
    return resolved.parent in allowed_parents and resolved.name.startswith(_ISOLATED_PREFIXES + ('native-test-',))


def os_passwd_home():
    try:
        pw_dir = pwd.getpwuid(os.getuid()).pw_dir
        if pw_dir:
            return Path(pw_dir).resolve()
    except (KeyError, OSError):
        pass
    return None


def protected_homes():
    homes = set()
    pw_home = os_passwd_home()
    if pw_home is not None:
        homes.add(pw_home)
    env_home = Path.home().resolve()
    if not _is_isolated_temp_dir(env_home):
        homes.add(env_home)
    return homes


def protected_user_labels():
    return {service_label(home) for home in protected_homes()}


def user_home_label():
    pw_home = os_passwd_home()
    return service_label(pw_home if pw_home is not None else Path.home())


def assert_isolated_room(room):
    resolved = Path(room).resolve()
    allowed_parents = {Path('/private/tmp'), Path(tempfile.gettempdir()).resolve()}
    assert resolved not in protected_homes(), f'refusing to operate on real HOME: {resolved}'
    assert resolved.parent in allowed_parents and resolved.name.startswith(_ISOLATED_PREFIXES), (
        f'refusing to operate outside isolated temp room: {resolved}'
    )
    return resolved


@contextmanager
def shield_signals():
    """Temporarily ignore SIGTERM/SIGINT so cleanup cannot be truncated mid-flight."""
    prev_term = signal.getsignal(signal.SIGTERM)
    prev_int = signal.getsignal(signal.SIGINT)
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    signal.signal(signal.SIGINT, signal.SIG_IGN)
    try:
        yield
    finally:
        signal.signal(signal.SIGTERM, prev_term)
        signal.signal(signal.SIGINT, prev_int)


def contains_path_boundary(text, base_path):
    if not base_path or not text:
        return False
    normalized = str(base_path).rstrip('/')
    if not normalized:
        return False
    pattern = r'(?:^|[\s="\'(])' + re.escape(normalized) + r'(?=/|\s|["\')]|$)'
    return re.search(pattern, text) is not None


def parse_launchctl_print(detail):
    args = []
    program = None
    working_dir = None
    in_args = False
    for raw in detail.splitlines():
        line = raw.strip()
        if not in_args:
            if line == 'arguments = {':
                in_args = True
            elif line.startswith('program = '):
                program = line[len('program = '):].strip()
            elif line.startswith('working directory = '):
                working_dir = line[len('working directory = '):].strip()
        else:
            if line == '}':
                in_args = False
                continue
            if not line:
                continue
            indexed = re.match(r'^\[\d+\]\s*=\s*(.*)$', line)
            args.append(indexed.group(1).strip() if indexed else line)
    home_arg = None
    for idx, token in enumerate(args):
        if token == '--home' and idx + 1 < len(args):
            home_arg = args[idx + 1]
            break
    return {
        'args': args,
        'program': program,
        'working_dir': working_dir,
        'home': home_arg,
    }


def install_termination_handlers():
    """Convert SIGTERM/SIGINT into Python unwind exceptions so finally blocks always bootout."""
    global _SIGNAL_HANDLERS_INSTALLED
    if _SIGNAL_HANDLERS_INSTALLED:
        return

    def _on_sigterm(signum, _frame):
        raise SystemExit(128 + signum)

    def _on_sigint(_signum, _frame):
        raise KeyboardInterrupt()

    signal.signal(signal.SIGTERM, _on_sigterm)
    signal.signal(signal.SIGINT, _on_sigint)
    _SIGNAL_HANDLERS_INSTALLED = True


def launchd_labels():
    result = subprocess.run(['/bin/launchctl', 'list'], capture_output=True, text=True, timeout=15)
    labels = set()
    for line in result.stdout.splitlines():
        parts = line.split()
        if len(parts) >= 3 and parts[2].startswith(_ENGINE_LABEL_PREFIX):
            labels.add(parts[2])
    return labels


def launchd_job_detail(label):
    if not label.startswith(_ENGINE_LABEL_PREFIX):
        return ''
    try:
        result = subprocess.run(
            ['/bin/launchctl', 'print', f'gui/{os.getuid()}/{label}'],
            capture_output=True,
            text=True,
            timeout=10,
        )
        return (result.stdout or '') + (result.stderr or '')
    except (OSError, subprocess.SubprocessError):
        return ''


def bootout_label(label):
    assert label.startswith(_ENGINE_LABEL_PREFIX), f'unexpected launchd label: {label}'
    assert label not in protected_user_labels(), f'refusing to bootout real user Engine label: {label}'
    try:
        result = subprocess.run(
            ['/bin/launchctl', 'bootout', f'gui/{os.getuid()}/{label}'],
            capture_output=True,
            text=True,
            timeout=15,
        )
        if result.returncode not in (0, 3) and label in launchd_labels():
            print(
                f'[magic-macos] launchctl bootout failed ({result.returncode}) for {label}: {result.stderr.strip()}',
                file=sys.stderr,
            )
    except (OSError, subprocess.SubprocessError) as exc:
        print(f'[magic-macos] launchctl bootout error for {label}: {exc}', file=sys.stderr)


def _room_aliases(room):
    resolved = str(assert_isolated_room(room))
    aliases = [resolved]
    if resolved.startswith('/private/tmp/'):
        aliases.append('/tmp/' + resolved[len('/private/tmp/'):])
    return aliases


def room_engine_pids(room):
    aliases = _room_aliases(room)
    self_pid = os.getpid()
    found = []
    try:
        output = subprocess.check_output(['/bin/ps', '-axo', 'pid=,command='], text=True, timeout=10)
    except (OSError, subprocess.SubprocessError):
        return found
    for row in output.splitlines():
        stripped = row.strip()
        if not stripped:
            continue
        parts = stripped.split(None, 1)
        if len(parts) != 2 or not parts[0].isdigit():
            continue
        pid = int(parts[0])
        cmd = parts[1]
        if pid == self_pid or not any(contains_path_boundary(cmd, alias) for alias in aliases):
            continue
        if any(token in cmd for token in ('magic-engine', 'engine.ts', 'controlled-helper.py', ' executor ')):
            found.append((pid, cmd))
    return found


def kill_room_processes(room, *, extra_pids=()):
    aliases = _room_aliases(room)
    targets = {pid for pid, _ in room_engine_pids(room)}
    for pid in extra_pids:
        if not isinstance(pid, int) or pid <= 1 or pid == os.getpid():
            continue
        try:
            cmd = subprocess.check_output(['/bin/ps', '-o', 'command=', '-p', str(pid)], text=True, timeout=5)
        except (OSError, subprocess.SubprocessError):
            continue
        if any(contains_path_boundary(cmd, alias) for alias in aliases):
            targets.add(pid)
    if not targets:
        return
    for pid in list(targets):
        try:
            os.kill(pid, signal.SIGTERM)
        except ProcessLookupError:
            targets.discard(pid)
        except PermissionError:
            pass
    deadline = time.monotonic() + 2.0
    while targets and time.monotonic() < deadline:
        for pid in list(targets):
            if not running(pid):
                targets.discard(pid)
        if targets:
            time.sleep(0.05)
    for pid in list(targets):
        try:
            os.kill(pid, signal.SIGKILL)
        except OSError:
            pass


def cleanup_room_launchd(room, *, extra_labels=(), host_pid=None):
    """Unconditionally bootout room-scoped launchd jobs and reap room-scoped engine processes."""
    resolved = assert_isolated_room(room)
    with shield_signals():
        protected = protected_user_labels()
        labels = {service_label(resolved)}
        plist_path = resolved / 'Library/Application Support/Magic Code/runtime/engine.plist'
        if plist_path.exists():
            try:
                loaded_plist = plistlib.loads(plist_path.read_bytes())
                plist_label = loaded_plist.get('Label')
                if isinstance(plist_label, str) and plist_label.startswith(_ENGINE_LABEL_PREFIX):
                    labels.add(plist_label)
            except Exception:
                pass
        for item in extra_labels:
            if isinstance(item, str) and item.startswith(_ENGINE_LABEL_PREFIX):
                labels.add(item)
        labels.difference_update(protected)
        for label in sorted(labels):
            bootout_label(label)
        try:
            plist_path.unlink(missing_ok=True)
        except OSError:
            pass
        extra = (host_pid,) if isinstance(host_pid, int) else ()
        kill_room_processes(resolved, extra_pids=extra)


def assert_room_clean(room):
    resolved = assert_isolated_room(room)
    label = service_label(resolved)
    deadline = time.monotonic() + 2.0
    while time.monotonic() < deadline:
        if label not in launchd_labels() and not room_engine_pids(resolved):
            return
        time.sleep(0.05)
    leaked_label = label if label in launchd_labels() else None
    leaked_procs = room_engine_pids(resolved)
    assert leaked_label is None and not leaked_procs, (
        f'isolated room leaked resources: label={leaked_label}, processes={leaked_procs}'
    )


def _is_engine_daemon(cmd):
    if not any(token in cmd for token in ('magic-engine', 'engine.ts', 'manager-child.ts', 'controlled-helper.py')):
        return False
    return (
        ' serve ' in cmd
        or cmd.endswith(' serve')
        or ' executor ' in cmd
        or cmd.endswith(' executor')
        or ' --serve ' in cmd
        or cmd.endswith(' --serve')
        or 'manager-child.ts engine ' in cmd
        or 'manager-child.ts race ' in cmd
    )


def _cmd_home_arg(cmd):
    match = re.search(r'(?:^|\s)--home\s+(.+?)(?=\s+--|$)', cmd)
    return match.group(1).strip() if match else None


def _scoped_engine_processes(scope):
    scope_str = str(Path(scope).resolve()) if scope else ''
    protected = protected_homes()
    self_pid = os.getpid()
    found = {}
    try:
        output = subprocess.check_output(['/bin/ps', '-axo', 'pid=,command='], text=True, timeout=10)
    except (OSError, subprocess.SubprocessError):
        return found
    for row in output.splitlines():
        stripped = row.strip()
        if not stripped:
            continue
        parts = stripped.split(None, 1)
        if len(parts) != 2 or not parts[0].isdigit():
            continue
        pid = int(parts[0])
        cmd = parts[1]
        if pid == self_pid or not _is_engine_daemon(cmd):
            continue
        # Never touch or flag the user's real ~/.magic production Engine.
        home_arg = _cmd_home_arg(cmd)
        if home_arg is not None:
            try:
                if Path(home_arg).resolve() in protected:
                    continue
            except OSError:
                pass
        in_scope = bool(scope_str and contains_path_boundary(cmd, scope_str))
        in_macos_temp = any(marker in cmd for marker in _MACOS_TEST_TEMP_MARKERS)
        if in_scope or in_macos_temp:
            found[str(pid)] = cmd
    return found


def leak_snapshot(scope=''):
    return {
        'labels': sorted(launchd_labels()),
        'processes': _scoped_engine_processes(scope),
    }


def check_leaks(before, scope=''):
    protected_labels = protected_user_labels()
    protected = protected_homes()
    scope_str = str(Path(scope).resolve()) if scope else ''
    before_labels = set(before.get('labels', []))
    before_procs = set(before.get('processes', {}).keys())

    def _scan():
        leaked_labels = []
        for label in sorted(launchd_labels() - before_labels - protected_labels):
            detail = launchd_job_detail(label)
            if detail:
                parsed = parse_launchctl_print(detail)
                if parsed['home']:
                    try:
                        if Path(parsed['home']).resolve() in protected:
                            continue
                    except OSError:
                        pass
                candidates = [v for v in (parsed['program'], parsed['working_dir'], *parsed['args']) if v]
                if not candidates and label not in launchd_labels():
                    continue
                in_scope = bool(scope_str and any(contains_path_boundary(v, scope_str) for v in candidates))
                in_macos_temp = any(any(marker in v for marker in _MACOS_TEST_TEMP_MARKERS) for v in candidates)
                if scope_str and not (in_scope or in_macos_temp):
                    continue
            elif label not in launchd_labels():
                continue
            leaked_labels.append(label)
        current_procs = _scoped_engine_processes(scope)
        leaked_procs = [
            {'pid': int(pid), 'command': cmd}
            for pid, cmd in sorted(current_procs.items())
            if pid not in before_procs
        ]
        return leaked_labels, leaked_procs

    deadline = time.monotonic() + 2.0
    leaked_labels, leaked_procs = _scan()
    while (leaked_labels or leaked_procs) and time.monotonic() < deadline:
        time.sleep(0.1)
        leaked_labels, leaked_procs = _scan()
    return leaked_labels, leaked_procs


def wait_line(process, timeout=25):
    selector = selectors.DefaultSelector()
    selector.register(process.stdout, selectors.EVENT_READ)
    try:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if selector.select(max(0, deadline - time.monotonic())):
                line = process.stdout.readline()
                if not line:
                    raise RuntimeError('App stdout closed before ready')
                event = json.loads(line)
                if event['event'] == 'app.error':
                    raise RuntimeError(event['reason'])
                if event['event'] == 'app.ready':
                    return event
        raise TimeoutError('App ready did not arrive')
    finally:
        selector.close()


def running(pid):
    try:
        os.kill(pid, 0)
        # A reaped-by-launchd zombie is no longer executing.
        return not subprocess.check_output(['ps', '-o', 'stat=', '-p', str(pid)], text=True).strip().startswith('Z')
    except (ProcessLookupError, subprocess.CalledProcessError):
        return False


def prepare_app(source, room):
    """Create a reviewable copy without launching or registering it."""
    room = assert_isolated_room(room)
    assert room.parent == Path('/private/tmp') and room.name.startswith('magic-system-test-')
    app = room / 'Magic Code.app'
    shutil.copytree(source, app)
    info = app / 'Contents/Info.plist'
    data = plistlib.loads(info.read_bytes())
    data['CFBundleIdentifier'] = 'com.magiccode.validation.' + uuid.uuid4().hex + '.dev'
    data['MagicSystemTestRoot'] = str(room)
    info.write_bytes(plistlib.dumps(data))
    assert not (app / 'Contents/Resources/controlled-helper.py').exists(), 'real Engine required'
    subprocess.run(['codesign', '--force', '--options', 'runtime', '--timestamp=none', '--sign',
                    os.environ.get('MAGIC_SIGN_IDENTITY', 'Apple Development: echojamieee@outlook.com (9JHY98AJMC)'), str(app)], check=True)
    return app


@contextmanager
def isolated_app(source):
    """Unique bundle/launchd identity; callers authorize system use."""
    install_termination_handlers()
    with tempfile.TemporaryDirectory(prefix='magic-system-test-', dir='/tmp') as temporary:
        room = Path(temporary).resolve()
        app = prepare_app(source, room)
        exc_active = False
        try:
            yield app, room
        except BaseException:
            exc_active = True
            raise
        finally:
            stop_engine(app, room, strict=False)
            if not exc_active:
                assert_room_clean(room)


def environment(room):
    return {'HOME': str(room), 'MAGIC_HOME': str(room), 'PATH': '/usr/bin:/bin', 'SHELL': '/bin/zsh', 'LANG': 'en_US.UTF-8'}


def stop_engine(app, room, *, strict=True):
    room = assert_isolated_room(room)
    info_path = Path(app) / 'Contents/Info.plist'
    if info_path.exists():
        info = plistlib.loads(info_path.read_bytes())
        assert info['CFBundleIdentifier'].startswith('com.magiccode.validation.') and info['MagicSystemTestRoot'] == str(room)
    discovery_path = room / 'Library/Application Support/Magic Code/runtime/host.json'
    host_pid = None
    if discovery_path.exists():
        try:
            host_pid = json.loads(discovery_path.read_text()).get('pid')
        except Exception:
            host_pid = None
    graceful_error = None
    try:
        registry = room / 'Library/Application Support/Magic Code/components.json'
        if registry.exists():
            engine = json.loads(registry.read_text())['engine']
            result = subprocess.run(
                [engine, 'service', 'remove', '--home', str(room)],
                env=environment(room),
                cwd=room,
                capture_output=True,
                text=True,
                timeout=40,
            )
            if result.returncode != 0 or json.loads(result.stdout)['state'] != 'stopped':
                graceful_error = AssertionError(result.stdout + result.stderr)
    except Exception as exc:
        graceful_error = exc
    finally:
        cleanup_room_launchd(room, host_pid=host_pid)
    if graceful_error is not None:
        if strict:
            raise graceful_error
        print(f'[magic-macos] stop_engine fallback cleanup used for {room}: {graceful_error}', file=sys.stderr)


def verify(source):
    install_termination_handlers()
    evidence = []
    with isolated_app(source) as (app, room):
        for scenario in ['shutdown', 'force-kill']:
            args = [str(app / 'Contents/MacOS/MagicCode')]
            if scenario == 'shutdown': args.append('--validation-quit')
            with (room / 'app.stderr.log').open('w') as stderr:
                process = subprocess.Popen(args, env=environment(room), cwd=room, stdout=subprocess.PIPE, stderr=stderr)
                second = None
                try:
                    event = wait_line(process)
                    discovery_path = Path(event['host'])
                    discovery = json.loads(discovery_path.read_text())
                    engine = discovery['pid']
                    assert running(engine) and '.app/' not in discovery['source']
                    assert 'app' not in discovery
                    assert discovery['base'].startswith(str(room) + '/')
                    assert discovery_path.stat().st_mode & 0o777 == 0o600
                    if scenario == 'force-kill': process.kill()
                    process.wait(timeout=15)
                    assert running(engine), 'App exit stopped Engine'
                    second = subprocess.Popen([str(app / 'Contents/MacOS/MagicCode')], env=environment(room), cwd=room, stdout=subprocess.PIPE, stderr=stderr)
                    next_record = json.loads(Path(wait_line(second)['host']).read_text())
                    assert next_record['pid'] == engine and next_record['serviceInstance'] == discovery['serviceInstance']
                    stop_engine(app, room)
                    assert not running(engine), 'explicit Engine stop did not finish'
                    evidence.append({'scenario': scenario, 'appExitPreservedEngine': True, 'reopenReusedEngine': True, 'explicitStopFinished': True})
                finally:
                    for child in [process, second]:
                        if child and child.poll() is None: child.kill(); child.wait(timeout=5)
    print(json.dumps(evidence))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('app', nargs='?', help='Path to Magic Code.app')
    mode.add_argument('--snapshot', metavar='PATH', help='Write pre-run launchd/process leak baseline snapshot JSON')
    mode.add_argument('--check-leaks', metavar='PATH', help='Verify no new isolated launchd jobs or engine processes leaked')
    parser.add_argument('--scope', default='', help='Repository/worktree root to scope process leak detection')
    args = parser.parse_args()
    if args.snapshot:
        Path(args.snapshot).write_text(json.dumps(leak_snapshot(args.scope), indent=2) + '\n')
    elif args.check_leaks:
        before = json.loads(Path(args.check_leaks).read_text())
        leaked_labels, leaked_procs = check_leaks(before, args.scope)
        if leaked_labels or leaked_procs:
            print(
                json.dumps({'leakedLaunchdLabels': leaked_labels, 'leakedProcesses': leaked_procs}, ensure_ascii=False, indent=2),
                file=sys.stderr,
            )
            sys.exit(1)
    else:
        verify(Path(args.app).resolve())
