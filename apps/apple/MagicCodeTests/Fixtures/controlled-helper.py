#!/usr/bin/python3
"""Native state-machine fixture. Only synthetic protocol, socket and trace files."""
import json
import os
from pathlib import Path
import signal
import socket
import sys
import threading
import time

import subprocess
import uuid


def _read_arg(flag):
    if flag in sys.argv:
        idx = sys.argv.index(flag)
        if idx + 1 < len(sys.argv):
            return sys.argv[idx + 1]
    return None


def _process_lstart(pid):
    try:
        out = subprocess.check_output(
            ['/bin/ps', '-o', 'lstart=', '-p', str(pid)],
            env={**os.environ, 'LC_ALL': 'C'},
            stderr=subprocess.DEVNULL,
            text=True,
            timeout=2,
        ).strip()
        return out or None
    except subprocess.CalledProcessError:
        return None
    except (OSError, subprocess.SubprocessError):
        return None


def _pid_alive(pid, expected_lstart=None):
    if not isinstance(pid, int) or pid <= 1:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        pass
    if expected_lstart:
        current_lstart = _process_lstart(pid)
        if current_lstart is None:
            return False
        if current_lstart != expected_lstart:
            return False
    return True


def _resolve_owner_pid(control_options):
    if 'ownerPid' in control_options:
        raw = control_options['ownerPid']
        return int(raw) if isinstance(raw, int) and not isinstance(raw, bool) and raw > 1 else None
    ppid = os.getppid()
    return ppid if ppid > 1 else None


def _limit_seconds(control_options, key, default):
    raw = control_options.get(key)
    if isinstance(raw, (int, float)) and not isinstance(raw, bool) and raw > 0:
        return float(raw)
    return default


base = Path(_read_arg('--home'))
options = json.loads((base / 'control.json').read_text())
state_file = base / 'engine.json'
if sys.argv[1] == 'service':
    action = sys.argv[2]
    def status():
        return json.loads(state_file.read_text()) if state_file.exists() else {'state': 'stopped', 'base': str(base / '.magic'), 'alive': False}
    current = status()
    if action == 'start' and current['state'] == 'stopped':
        (base / 'stop-request').unlink(missing_ok=True)
        serve_cmd = [sys.executable, sys.argv[0], '--serve', '--home', str(base)]
        owner_pid = _resolve_owner_pid(options)
        if owner_pid is not None:
            serve_cmd.extend(['--owner-pid', str(owner_pid)])
        subprocess.Popen(
            serve_cmd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
            close_fds=True,
        )
        deadline = time.monotonic() + 5
        while current['state'] != 'ready' and time.monotonic() < deadline:
            time.sleep(.01); current = status()
    elif action == 'switch':
        if any(work.get('affected') for work in options.get('works', [])):
            current = {**current, 'state': 'failed', 'error': '仍有所属工作责任，无法切换基础路径'}
    elif action in ['stop', 'remove'] and current.get('alive'):
        request = _read_arg('--request') or str(uuid.uuid4())
        if options.get('stop') == 'error' and not (base / 'failed-once').exists():
            (base / 'failed-once').touch()
            current = {**current, 'state': 'failed', 'error': '受控核销失败'}
        else:
            recorded_pid = current.get('record', {}).get('pid')
            if isinstance(recorded_pid, int) and not _pid_alive(recorded_pid):
                current = {**current, 'state': 'stopped', 'alive': False, 'record': {**current.get('record', {}), 'state': 'stopped'}}
                temporary = base / 'engine.tmp'
                temporary.write_text(json.dumps(current))
                os.replace(temporary, state_file)
            else:
                (base / 'stop-request').write_text(request)
                deadline = time.monotonic() + 5
                while current['state'] != 'stopped' and time.monotonic() < deadline:
                    time.sleep(.01); current = status()
    print(json.dumps(current)); sys.exit(0)
host = str(uuid.uuid4())
identity = {'protocol': options.get('protocol', 5), 'version': options.get('version', '0.0.0'), 'source': options.get('source', str(Path(sys.argv[0]).resolve())),
            'serviceInstance': 'controlled-' + host, 'base': str(base / '.magic')}
endpoint = '/tmp/magic-native-' + host[:12] + '.sock'
record = {**identity, 'socket': endpoint, 'lifecycle': host, 'state': 'ready', 'pid': os.getpid()}
owner_pid_raw = _read_arg('--owner-pid')
owner_pid = int(owner_pid_raw) if owner_pid_raw and owner_pid_raw.isdigit() and int(owner_pid_raw) > 1 else None
owner_lstart = _process_lstart(owner_pid) if owner_pid is not None else None
started_at = time.monotonic()
last_activity = started_at
active_clients = 0
stop_event = threading.Event()
exit_reason = 'stop-request'


def _on_signal(_signum, _frame):
    global exit_reason
    exit_reason = 'signal'
    stop_event.set()


signal.signal(signal.SIGTERM, _on_signal)
signal.signal(signal.SIGINT, _on_signal)


def publish(state):
    if not base.exists():
        return
    value = {'state': state, 'base': identity['base'], 'alive': state != 'stopped', 'record': {**record, 'state': state}}
    temporary = base / 'engine.tmp'
    try:
        temporary.write_text(json.dumps(value))
        os.replace(temporary, state_file)
    except OSError:
        try: temporary.unlink(missing_ok=True)
        except OSError: pass
mutex = threading.Lock()
clients = []
accepting = True
revision = 0


def trace(event, **values):
    if not base.exists():
        return
    with mutex:
        try:
            with (base / 'trace.jsonl').open('a') as out:
                out.write(json.dumps({'event': event, **values}) + '\n')
        except OSError:
            pass


def emit(message):
    print(json.dumps(message), flush=True)


def work():
    return {'session': 'session-completed', 'title': '已经处理的事项', 'workspace': [str(base)],
            'state': 'idle', 'since': 1, 'gen': None, 'affected': False, 'archived': False, 'canArchive': True, 'terminalOpen': False,
            'currentNotice': {'id': 'notice-completed', 'session': 'session-completed', 'kind': 'done',
                         'at': 1, 'unread': False, 'deliveredTo': ['local'], 'fact': 'event:1', 'source': {'session': 'session-completed', 'entry': 1}}}


def projection():
    global revision
    revision += 1
    return {'serviceInstance': identity['serviceInstance'], 'revision': options.get('revision', revision),
            'accepting': accepting, 'scheduleSummary': options.get('summary'), 'works': options.get('works', [work()] if options.get('notice') else [])}


def send(client, message):
    try: client.sendall((json.dumps(message) + '\n').encode())
    except OSError: pass


def observe(client):
    global active_clients, last_activity
    with mutex:
        clients.append(client)
        active_clients += 1
        last_activity = time.monotonic()
    try:
        for line in client.makefile('rb'):
            with mutex:
                last_activity = time.monotonic()
            message = json.loads(line)
            trace('observer', message=message)
            if message['t'] == 'hello':
                value = projection()
                trace('welcome-sent', projection=value)
                send(client, {'t': 'native.welcome', 'identity': identity, 'projection': value})
            elif message['t'].startswith('companion.'):
                reply = {'t': 'companion.result', 'request': message['request']}
                if message['t'] == 'companion.schedule':
                    command = message['command']
                    if command['type'] == 'schedule.runs':
                        reply['runs'] = [r for r in options.get('reports', []) if r['inboxStatus'] == command.get('inboxStatus')]
                    elif command['type'] == 'schedule.list':
                        reply['schedules'] = options.get('schedules', [])
                elif message['t'] == 'companion.report':
                    run = next((r for r in options.get('reports', []) if r['id'] == message['runId']), None)
                    if run is not None:
                        reply['report'] = run
                        if message['runId'] in options.get('reportBlocks', {}):
                            reply['reportBlocks'] = options['reportBlocks'][message['runId']]
                        else:
                            entries = options.get('history', {}).get(run['sessionId'], [])
                            assistant = next((e for e in reversed(entries) if e.get('kind') == 'assistant'), None)
                            reply['reportBlocks'] = assistant['blocks'] if assistant is not None else []
                elif message['t'] == 'companion.workspace.list':
                    reply['workspaces'] = options.get('workspaces', [])
                elif message['t'] == 'companion.history':
                    reply['rich'] = options.get('history', {}).get(message['session'], [])
                send(client, reply)
            elif message['t'] == 'native.memory':
                send(client, {'t': 'native.memory.result', 'request': message['request'], 'serviceInstance': identity['serviceInstance'], 'session': message['session']})
            elif message['t'] == 'native.sessions':
                rows = options.get('works', [work()] if options.get('notice') else [])
                sessions = [{'id': row['session'], 'title': row['title'], 'at': row['since'], 'workspace': row['workspace'],
                             'state': row['state'], 'archived': row['archived'], 'canArchive': row['canArchive'], 'terminalOpen': row['terminalOpen']}
                            for row in rows if row['archived'] == message.get('archived', False)
                            and message.get('search', '').lower() in row['title'].lower()
                            and (not message.get('workspace') or message['workspace'] == row['workspace'])]
                send(client, {'t': 'native.sessions.result', 'request': message['request'], 'serviceInstance': identity['serviceInstance'], 'sessions': sessions})
            elif message['t'] == 'native.history':
                send(client, {'t': 'native.history.result', 'request': message['request'], 'serviceInstance': identity['serviceInstance'], 'session': message['session'],
                              'entries': options.get('entries', [{'id': 1, 'kind': 'assistant', 'content': {'text': '保存的完整回复'}, 'at': 1}]), 'events': options.get('events', []), 'done': True})
            elif message['t'] == 'native.session.manage':
                results = []
                rows = options.get('works', [])
                for item in message['items']:
                    row = next((row for row in rows if row['session'] == item['session']), None)
                    ok = row is not None and message['serviceInstance'] == identity['serviceInstance']
                    if ok and item['action'] == 'archive': ok = row['canArchive']
                    if ok:
                        if item['action'] == 'rename': row['title'] = item['title']
                        else: row['archived'] = item['action'] == 'archive'
                    results.append({**item, 'ok': ok, **({'archived': row['archived']} if ok else {'error': '资格已变化'})})
                send(client, {'t': 'native.session.managed', 'request': message['request'], 'serviceInstance': identity['serviceInstance'], 'results': results})
            elif message['t'] == 'native.inspect':
                target = next((row for row in options.get('works', [work()]) if row['session'] == message['session']), None)
                if options.get('inspectGate'):
                    trace('inspect-waiting')
                    deadline = time.monotonic() + 5
                    while not (base / 'allow-inspect').exists() and time.monotonic() < deadline: time.sleep(.01)
                    target = options.get('inspectWork', target)
                    if options.get('systemTest') and target:
                        options['works'] = [target if row['session'] == message['session'] else row for row in options['works']]
                        temporary = base / 'control-inspect.json'
                        temporary.write_text(json.dumps(options)); os.replace(temporary, base / 'control.json')
                target = options.get('inspectWork', target)
                if target and (options.get('uncheckedInspect') or message.get('notice') is None or target.get('currentNotice', {}).get('id') == message['notice']):
                    send(client, {'t': 'native.inspected', 'request': message['request'], 'work': target})
                    trace('inspected-sent', request=message['request'])
                else:
                    send(client, {'t': 'native.inspected', 'request': message['request'], 'error': '事项已不可达'})
                    trace('inspected-sent', request=message['request'])
            elif message['t'] in ['native.read', 'native.delivered'] and options.get('systemTest'):
                for row in options.get('works', []):
                    notice = row.get('currentNotice')
                    if notice and notice['id'] in message['ids']:
                        if message['t'] == 'native.read':
                            notice['unread'] = False
                        else:
                            receiver = message.get('receiver') or 'local'
                            delivered_to = notice.setdefault('deliveredTo', [])
                            if receiver not in delivered_to:
                                delivered_to.append(receiver)
                temporary = base / 'control-ack.json'
                temporary.write_text(json.dumps(options)); os.replace(temporary, base / 'control.json')
                with mutex:
                    snapshot = list(clients)
                for observer in snapshot: send(observer, {'t': 'native.projection', 'projection': projection()})
    except (OSError, ValueError):
        pass
    finally:
        with mutex:
            if client in clients:
                clients.remove(client)
            active_clients = max(0, active_clients - 1)
            last_activity = time.monotonic()
        try: client.close()
        except OSError: pass


server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
server.bind(endpoint)
server.listen()


def accept():
    while not stop_event.is_set():
        try: client, _ = server.accept()
        except OSError: return
        threading.Thread(target=observe, args=(client,), daemon=True).start()


threading.Thread(target=accept, daemon=True).start()

def watch_control():
    global options, max_idle_seconds, max_lifetime_seconds
    while not stop_event.is_set() and base.exists():
        if stop_event.wait(0.2):
            return
        command_file = base / 'observer-command.json'
        if options.get('observerControl') and command_file.exists():
            try:
                command = json.loads(command_file.read_text()); command_file.unlink()
            except (OSError, ValueError):
                continue
            trace('observer-command', command=command)
            with mutex:
                snapshot = list(clients)
            for observer in snapshot:
                if command.get('disconnect'):
                    try: observer.shutdown(socket.SHUT_RDWR)
                    except OSError: pass
                elif 'messages' in command:
                    for message in command['messages']: send(observer, message)
                elif 'message' in command: send(observer, command['message'])
        try: latest = json.loads((base / 'control.json').read_text())
        except (OSError, ValueError): continue
        if latest != options:
            options = latest
            max_idle_seconds = _limit_seconds(options, 'maxIdleSeconds', 300.0)
            max_lifetime_seconds = _limit_seconds(options, 'maxLifetimeSeconds', 900.0)
            with mutex:
                snapshot = list(clients)
            for observer in snapshot: send(observer, {'t': 'native.projection', 'projection': projection()})

max_idle_seconds = _limit_seconds(options, 'maxIdleSeconds', 300.0)
max_lifetime_seconds = _limit_seconds(options, 'maxLifetimeSeconds', 900.0)
if options.get('systemTest') or options.get('observerControl'): threading.Thread(target=watch_control, daemon=True).start()
trace('started', identity=identity)
publish('ready')
next_owner_check = started_at + 0.25
try:
    while not stop_event.is_set():
        if not base.exists():
            exit_reason = 'home-removed'
            break
        stop_file = base / 'stop-request'
        if stop_file.exists():
            exit_reason = 'stop-request'
            try:
                trace('shutdown', message={'request': stop_file.read_text()})
            except OSError:
                pass
            break
        now = time.monotonic()
        if now - started_at >= max_lifetime_seconds:
            exit_reason = 'max-lifetime'
            break
        with mutex:
            idle_now = active_clients == 0 and (now - last_activity) >= max_idle_seconds
        if idle_now:
            exit_reason = 'max-idle'
            break
        if owner_pid is not None and now >= next_owner_check:
            next_owner_check = now + 0.25
            if not _pid_alive(owner_pid, owner_lstart):
                exit_reason = 'owner-exited'
                break
        stop_event.wait(0.02)
    accepting = False
finally:
    stop_event.set()
    accepting = False
    try: server.close()
    except OSError: pass
    with mutex:
        snapshot = list(clients)
    for client in snapshot:
        try: client.shutdown(socket.SHUT_RDWR)
        except OSError: pass
        try: client.close()
        except OSError: pass
    try: os.unlink(endpoint)
    except OSError: pass
    if base.exists():
        publish('stopped')
        trace('exiting', reason=exit_reason)
