#!/usr/bin/env python3
"""Unified probe for packaged macOS CLI and Engine helpers in an isolated root."""
import argparse
from contextlib import contextmanager
import http.server
import json
import os
from pathlib import Path
import plistlib
import shlex
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from verify import (
    assert_room_clean,
    cleanup_room_launchd,
    install_termination_handlers,
    running,
    shield_signals,
)


@contextmanager
def isolated_host(engine, room, env):
    discovery = room / 'Library/Application Support/Magic Code/runtime/host.json'
    discovery.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    (discovery.parent.parent / 'components.json').write_text(json.dumps({'engine': str(engine)}))
    with (room / 'engine.stderr.log').open('w') as error:
        process = subprocess.Popen(
            [
                str(engine), 'serve',
                '--home', str(room),
                '--parent', str(room),
                '--source', str(engine),
                '--discovery', str(discovery),
                '--lifecycle', str(uuid.uuid4()),
                '--exit-on-stdin-eof',
            ],
            cwd=room,
            env=env,
            stdin=subprocess.PIPE,
            stdout=subprocess.DEVNULL,
            stderr=error,
        )
        threading.Thread(target=process.wait, daemon=True).start()
        record = None
        exc_active = False
        try:
            deadline = time.monotonic() + 20
            while time.monotonic() < deadline:
                if discovery.exists():
                    record = json.loads(discovery.read_text())
                    if record['state'] == 'ready':
                        break
                if process.poll() is not None:
                    raise RuntimeError('isolated Engine exited before ready')
                time.sleep(0.025)
            assert record and record['state'] == 'ready' and record['pid'] == process.pid, record
            yield record
        except BaseException:
            exc_active = True
            raise
        finally:
            stop_error = None
            try:
                if discovery.exists():
                    json.loads(discovery.read_text())
                    result = subprocess.run(
                        [str(engine), 'service', 'stop', '--home', str(room)],
                        text=True,
                        capture_output=True,
                        env=env,
                        cwd=room,
                        timeout=55,
                    )
                    if result.returncode != 0 or json.loads(result.stdout)['state'] != 'stopped':
                        stop_error = AssertionError(result.stdout + result.stderr)
            except Exception as exc:
                stop_error = exc
            finally:
                with shield_signals():
                    try:
                        if process.stdin is not None:
                            try:
                                process.stdin.close()
                            except OSError:
                                pass
                        try:
                            code = process.wait(timeout=20)
                            if code != 0 and stop_error is None:
                                stop_error = AssertionError(f'isolated Engine exited with {code}')
                        except subprocess.TimeoutExpired as exc:
                            if stop_error is None:
                                stop_error = exc
                    finally:
                        try:
                            if process.poll() is None:
                                process.kill()
                                try:
                                    process.wait(timeout=5)
                                except subprocess.TimeoutExpired:
                                    pass
                        finally:
                            cleanup_room_launchd(room, host_pid=process.pid)
            if stop_error is not None:
                if not exc_active:
                    raise stop_error
                print(f'[magic-macos] isolated_host stop fallback for {room}: {stop_error}', file=sys.stderr)


def probe(app):
    install_termination_handlers()
    app = Path(app).resolve()
    cli = app / 'Contents/Helpers/magic-cli'
    engine = app / 'Contents/Helpers/magic-engine'
    assert cli.is_file(), f'missing helper: {cli}'
    assert engine.is_file(), f'missing helper: {engine}'
    plist = plistlib.loads((app / 'Contents/Info.plist').read_bytes())
    plist_version = plist['CFBundleShortVersionString']
    plist_build = str(plist['CFBundleVersion'])
    plist_protocol = int(plist['MagicProtocolVersion'])

    with tempfile.TemporaryDirectory(prefix='magic-probe-', dir='/tmp') as temporary:
        room = Path(temporary).resolve()
        marker = room / 'tool.pid'
        calls = []
        lock = threading.Lock()
        stream_started = threading.Event()
        release = threading.Event()

        class Model(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
                if not body.get('tools'):
                    frames = [
                        {
                            'id': 'probe-title',
                            'object': 'chat.completion.chunk',
                            'created': 1,
                            'model': 'probe',
                            'choices': [{'index': 0, 'delta': {'content': 'Native probe'}}],
                        },
                        {
                            'id': 'probe-title',
                            'object': 'chat.completion.chunk',
                            'created': 1,
                            'model': 'probe',
                            'choices': [{'index': 0, 'delta': {}, 'finish_reason': 'stop'}],
                        },
                    ]
                    payload = (''.join('data: ' + json.dumps(x) + '\n\n' for x in frames) + 'data: [DONE]\n\n').encode()
                    self.send_response(200)
                    self.send_header('Content-Type', 'text/event-stream')
                    self.send_header('Content-Length', str(len(payload)))
                    self.end_headers()
                    self.wfile.write(payload)
                    return

                with lock:
                    calls.append(body)
                    call_count = len(calls)

                if call_count == 1:
                    delta = {
                        'tool_calls': [{
                            'index': 0,
                            'id': 'probe-fg-call',
                            'type': 'function',
                            'function': {
                                'name': 'exec',
                                'arguments': json.dumps({
                                    'command': 'echo native-probe-tool-ok',
                                    'description': 'Run native foreground probe command',
                                }),
                            },
                        }]
                    }
                    finish = 'tool_calls'
                elif call_count == 2:
                    cmd = f'echo $$ > {shlex.quote(str(marker))}; echo native-probe-bg-started; /bin/sleep 30'
                    delta = {
                        'tool_calls': [{
                            'index': 0,
                            'id': 'probe-bg-call',
                            'type': 'function',
                            'function': {
                                'name': 'exec',
                                'arguments': json.dumps({
                                    'command': cmd,
                                    'description': 'Run native background probe command',
                                    'background': True,
                                }),
                            },
                        }]
                    }
                    finish = 'tool_calls'
                else:
                    self.send_response(200)
                    self.send_header('Content-Type', 'text/event-stream')
                    self.end_headers()
                    self.wfile.write(b': model-waiting\n\n')
                    self.wfile.flush()
                    stream_started.set()
                    release.wait(30)
                    return

                frames = [
                    {
                        'id': f'probe-{call_count}',
                        'object': 'chat.completion.chunk',
                        'created': 1,
                        'model': 'probe',
                        'choices': [{'index': 0, 'delta': delta}],
                    },
                    {
                        'id': f'probe-{call_count}',
                        'object': 'chat.completion.chunk',
                        'created': 1,
                        'model': 'probe',
                        'choices': [{'index': 0, 'delta': {}, 'finish_reason': finish}],
                        'usage': {'prompt_tokens': 10, 'completion_tokens': 10, 'total_tokens': 20},
                    },
                ]
                payload = (''.join('data: ' + json.dumps(x) + '\n\n' for x in frames) + 'data: [DONE]\n\n').encode()
                self.send_response(200)
                self.send_header('Content-Type', 'text/event-stream')
                self.send_header('Content-Length', str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

        server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Model)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        env = {'HOME': str(room), 'MAGIC_HOME': str(room), 'PATH': '/usr/bin:/bin', 'SHELL': '/bin/zsh', 'LANG': 'en_US.UTF-8'}
        client = None
        reader = None
        owned_pids = []
        owned_group = None
        exc_active = False
        try:
            # 1. magic-cli / magic-engine version parity with Info.plist
            version_res = subprocess.run(
                [str(cli), '--version', '--json'],
                cwd=room, env=env, capture_output=True, text=True, timeout=20,
            )
            assert version_res.returncode == 0, version_res.stdout + version_res.stderr
            version_info = json.loads(version_res.stdout)
            assert version_info == {
                'component': 'cli',
                'version': plist_version,
                'build': plist_build,
                'protocol': plist_protocol,
            }, (version_info, plist_version, plist_build, plist_protocol)

            version_text_res = subprocess.run(
                [str(cli), '--version'],
                cwd=room, env=env, capture_output=True, text=True, timeout=20,
            )
            assert version_text_res.returncode == 0, version_text_res.stdout + version_text_res.stderr
            assert version_text_res.stdout.strip() == f'magic {plist_version} ({plist_build})', version_text_res.stdout

            engine_version_res = subprocess.run(
                [str(engine), '--version', '--json'],
                cwd=room, env=env, capture_output=True, text=True, timeout=20,
            )
            assert engine_version_res.returncode == 0, engine_version_res.stdout + engine_version_res.stderr
            engine_version_info = json.loads(engine_version_res.stdout)
            assert engine_version_info == {
                'component': 'engine',
                'version': plist_version,
                'build': plist_build,
                'protocol': plist_protocol,
            }, (engine_version_info, plist_version, plist_build, plist_protocol)

            # Write isolated config with cantrip/spell/arcane only (no models.default).
            (room / '.magic').mkdir(mode=0o700, exist_ok=True)
            (room / '.magic/config.json').write_text(json.dumps({
                'workspaceRoots': [str(room)],
                'models': {choice: {'provider': 'local', 'model': 'probe'} for choice in ['cantrip', 'spell', 'arcane']},
                'providers': {
                    'local': {
                        'protocol': 'chat-completions',
                        'apiKey': 'synthetic-probe-key',
                        'baseURL': f'http://127.0.0.1:{server.server_port}/v1',
                    }
                },
            }))

            # 2. magic-cli doctor (isolated HOME/MAGIC_HOME/cwd=room)
            doctor_res = subprocess.run(
                [str(cli), 'doctor'],
                cwd=room, env=env, capture_output=True, text=True, timeout=20,
            )
            assert doctor_res.returncode == 0, doctor_res.stdout + doctor_res.stderr
            doctor_out = doctor_res.stdout
            assert '配置' in doctor_out and '工作区' in doctor_out and ('Skills' in doctor_out or '技能' in doctor_out), doctor_out

            # 3. Start isolated_host and verify magic-cli engine status + 4. Unix socket roundtrip
            with isolated_host(engine, room, env) as discovery:
                status_res = subprocess.run(
                    [str(cli), 'engine', 'status'],
                    cwd=room, env=env, capture_output=True, text=True, timeout=20,
                )
                assert status_res.returncode == 0, status_res.stdout + status_res.stderr
                assert 'ready' in status_res.stdout and discovery['base'] in status_res.stdout, status_res.stdout

                client = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                client.connect(discovery['socket'])
                reader = client.makefile('rb')

                def send(message):
                    client.sendall((json.dumps(message) + '\n').encode())

                send({
                    't': 'hello',
                    'role': 'client',
                    **{k: discovery[k] for k in ['protocol', 'version', 'source']},
                    'cwd': str(room),
                })
                client.settimeout(10)
                while True:
                    line = reader.readline()
                    if not line:
                        raise RuntimeError('Engine socket closed before welcome')
                    if json.loads(line).get('t') == 'welcome':
                        break

                send({
                    't': 'cmd',
                    'gen': None,
                    'environment': env,
                    'cmd': {'type': 'input.submit', 'text': 'Run the controlled native probe.'},
                })
                assert stream_started.wait(25), 'third model stream did not start'

                with lock:
                    recorded = list(calls)
                assert len(recorded) >= 3, f'expected 3 model requests, got {len(recorded)}'
                assert 'native-probe-tool-ok' in json.dumps(recorded[1]), 'foreground exec output missing in second request'

                deadline = time.monotonic() + 10
                while not (marker.exists() and marker.read_text().strip().isdigit()) and time.monotonic() < deadline:
                    time.sleep(0.02)
                assert marker.exists() and marker.read_text().strip().isdigit(), 'owned background tool did not start'

                tool_pid = int(marker.read_text().strip())
                group = os.getpgid(tool_pid)
                owned_group = group
                table = subprocess.check_output(['ps', '-axo', 'pid=,pgid='], text=True)
                owned_pids = [
                    int(row.split()[0])
                    for row in table.splitlines()
                    if len(row.split()) == 2 and int(row.split()[1]) == group
                ]
                assert tool_pid in owned_pids and running(discovery['pid'])

                client.shutdown(socket.SHUT_RDWR)
                reader.close()
                client.close()
                reader = None
                client = None
                assert running(tool_pid), 'closing client stopped background work'

            assert not running(discovery['pid']), 'Engine process still running after stop'
            assert not any(running(pid) for pid in owned_pids), f'owned tool group still alive: {owned_pids}'

            print(json.dumps({
                'versionCheck': version_info,
                'doctorPassed': True,
                'engineStatusPassed': True,
                'foregroundToolPassed': True,
                'modelRequests': len(recorded),
                'clientClosePreservedWork': True,
                'streamAndOwnedGroupReclaimed': True,
            }))
        except BaseException:
            exc_active = True
            raise
        finally:
            with shield_signals():
                try:
                    release.set()
                    if reader is not None:
                        try:
                            reader.close()
                        except OSError:
                            pass
                    if client is not None:
                        try:
                            client.close()
                        except OSError:
                            pass
                    try:
                        server.shutdown()
                    finally:
                        server.server_close()
                finally:
                    try:
                        if owned_group is not None and any(running(pid) for pid in owned_pids):
                            try:
                                os.killpg(owned_group, signal.SIGKILL)
                            except OSError:
                                pass
                    finally:
                        cleanup_room_launchd(room)
            if not exc_active:
                assert_room_clean(room)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('app', help='Path to Magic Code.app')
    args = parser.parse_args()
    probe(args.app)
