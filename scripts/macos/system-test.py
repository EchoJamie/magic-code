#!/usr/bin/env python3
"""Prepare a signed, isolated native system-test identity. No permission writes by default.

grant/restore require prior human authorization; preparing or inspecting cannot grant it.
"""
import argparse
import json
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import sys
import tempfile
import time
import uuid
from verify import assert_isolated_room, install_termination_handlers, kill_room_processes, shield_signals


def stop_controlled_fixture(root, *, strict=True):
    root = assert_isolated_room(root)
    graceful_error = None
    with shield_signals():
        try:
            fixture = root / 'components/magic-engine'
            if fixture.exists():
                result = subprocess.run(
                    [fixture, 'service', 'stop', '--home', str(root), '--request', str(uuid.uuid4())],
                    cwd=root, env={'HOME': str(root), 'PATH': '/usr/bin:/bin', 'SHELL': '/bin/zsh', 'LANG': 'zh_CN.UTF-8'},
                    capture_output=True, text=True, timeout=15, check=True,
                )
                assert json.loads(result.stdout)['state'] == 'stopped'
        except Exception as exc:
            graceful_error = exc
        finally:
            kill_room_processes(root)
    if graceful_error is not None:
        if strict:
            raise graceful_error
        print(f'[magic-macos] stop_controlled_fixture fallback cleanup used for {root}: {graceful_error}', file=sys.stderr)


def write(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix('.next')
    temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n'); temporary.chmod(0o600)
    temporary.replace(path)


def prepare(output):
    assert not (output / 'manifest.json').exists(), 'preserve the existing identity; choose another output'
    native = Path('.artifacts/macos/DerivedData/Build/Products/Debug/Magic Code.app').resolve()
    assert native.exists(), 'build the native Debug target and helper first'
    root = Path(tempfile.mkdtemp(prefix='magic-system-test-', dir='/tmp')).resolve(); root.chmod(0o700)
    bundle = 'com.magiccode.validation.' + uuid.uuid4().hex + '.dev'
    # 显示名要可区分：每轮建新身份，避免系统设置通知列表出现同名条目难以辨认；
    # 后缀取 bundle 里的短码，自证且各轮天然不重名。
    display = 'Magic Code 系统验收 ' + bundle.split('.')[3][:4]
    app = output / ('Magic Code 系统验收.app')
    subprocess.run(['ditto', str(native), str(app)], check=True)
    shutil.rmtree(app / 'Contents/Helpers', ignore_errors=True)
    fixture = root / 'components/magic-engine'
    fixture.parent.mkdir()
    shutil.copy2('apps/apple/MagicCodeTests/Fixtures/controlled-helper.py', fixture); fixture.chmod(0o700)
    cli = root / 'components/magic-cli'
    cli.write_text('#!/bin/sh\nexit 0\n'); cli.chmod(0o700)
    write(root / 'Library/Application Support/Magic Code/components.json', {'engine': str(fixture), 'cli': str(cli)})
    plist = app / 'Contents/Info.plist'
    info = plistlib.loads(plist.read_bytes())
    info.update({'CFBundleIdentifier': bundle, 'CFBundleName': display,
                 'CFBundleDisplayName': display, 'MagicSystemTestRoot': str(root)})
    plist.write_bytes(plistlib.dumps(info))
    write(root / 'control.json', {'systemTest': True, 'version': info['CFBundleShortVersionString'],
                                'source': str(fixture), 'works': []})
    with (output / 'signature.log').open('w') as log:
        subprocess.run(['codesign', '--force', '--options', 'runtime', '--timestamp=none', '--sign', os.environ.get('MAGIC_SIGN_IDENTITY', 'Apple Development: echojamieee@outlook.com (9JHY98AJMC)'), str(app)], stdout=log, stderr=log, check=True)
        subprocess.run(['codesign', '--verify', '--deep', '--strict', '--verbose=2', str(app)], stdout=log, stderr=log, check=True)
    write(output / 'manifest.json', {'app': str(app), 'bundle': bundle, 'root': str(root),
          'defaultCapabilities': [], 'realSystemActionsAuthorized': False, 'controlledHost': True,
          'nativeExecutableMtime': (native / 'Contents/MacOS/MagicCode').stat().st_mtime})
    print(output / 'manifest.json')


def state(manifest):
    root = Path(manifest['root'])
    path = root / 'system-state.json'
    return json.loads(path.read_text()) if path.exists() else {'state': 'not-launched', 'defaultCapabilities': []}


def command(root, action): write(root / 'system-command.json', {'action': action, 'id': str(uuid.uuid4())})


def case(root, name):
    control = json.loads((root / 'control.json').read_text())
    now = int(time.time() * 1000)
    def row(letter, kind):
        session = 'system-notification-' + letter
        title = {'A': '通知验收 A：需要答复', 'B': '通知验收 B：失败', 'E': '通知验收 E：结果', 'F': '通知验收 F：勿扰'}.get(letter, '通知验收 ' + letter + '：结果')
        notice = str(uuid.uuid4())
        return {'session': session, 'title': title, 'workspace': [str(root / '原生验收')],
                'state': 'waiting' if kind == 'needs-you' else 'idle', 'since': now, 'gen': 1 if kind == 'needs-you' else None,
                'affected': kind == 'needs-you', 'reason': '系统通知隔离验收', 'archived': False,
                'canArchive': kind != 'needs-you', 'terminalOpen': False,
                'currentNotice': {'id': notice, 'session': session, 'kind': kind, 'at': now, 'unread': True,
                                  'deliveredTo': [], 'fact': 'entry:1', 'source': {'session': session, 'entry': 1}}}
    if name == 'empty': control['works'] = []
    elif name == 'A': control['works'] = [row('A', 'needs-you')]
    elif name == 'B': control['works'] = [row('B', 'failed')]
    elif name == 'CD': control['works'] = [row('C', 'done'), row('D', 'done')]
    elif name in ['E', 'F']: control['works'] = [row(name, 'done')]
    elif name == 'default-off': control['works'] = [row('默认关闭', 'done')]
    write(root / 'control.json', control)


if __name__ == '__main__':
    install_termination_handlers()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['prepare', 'read-only', 'launch', 'status', 'grant', 'case', 'restore-notifications', 'restore-login', 'revoke', 'quit'])
    parser.add_argument('--output', default='.artifacts/macos/system-test')
    parser.add_argument('--allow', choices=['notifications', 'login', 'n7'], action='append', default=[])
    parser.add_argument('--authorization', help='exact prior human approval reference; never inferred from this script')
    parser.add_argument('--case', choices=['empty', 'default-off', 'A', 'B', 'CD', 'E', 'F'])
    parser.add_argument('--show-status', action='store_true')
    args = parser.parse_args(); output = Path(args.output).resolve(); output.mkdir(parents=True, exist_ok=True)
    if args.action == 'prepare': prepare(output)
    else:
        manifest = json.loads((output / 'manifest.json').read_text()); root = Path(manifest['root'])
        assert root.parent == Path('/private/tmp') and root.name.startswith('magic-system-test-')
        authorization = root / 'system-authorization.json'
        if args.action in ['read-only', 'launch']:
            flags = ['--validation-show-status'] if args.show_status else []
            if args.action == 'read-only': assert not authorization.exists(), 'read-only run requires no capability grant'
            if args.action == 'launch':
                # 必须让 LaunchServices 启动（open），不能直接 exec 二进制：直接 exec 拿不到通知能力，
                # 系统在弹框之前即返回 Notifications are not allowed for this application。
                # 隔离不受影响：验证根固定在副本 Info.plist 的 MagicSystemTestRoot，Debug 启动入口优先取它。
                exc_active = False
                try:
                    subprocess.run(['open', '-n', manifest['app'], '--args', *flags], check=True)
                    write(output / 'launch.json', {'launchedVia': 'open', 'app': manifest['app']})
                    # 等它起完（open 不给我们进程句柄，就按可执行文件路径找）
                    executable = str(Path(manifest['app']) / 'Contents/MacOS/MagicCode')
                    for _ in range(120):
                        time.sleep(0.5)
                        if any(executable in line for line in subprocess.run(['ps', '-Ao', 'command'], capture_output=True, text=True).stdout.splitlines()): break
                    # 等到用户 quit（进程按路径消失）为止
                    while any(executable in line for line in subprocess.run(['ps', '-Ao', 'command'], capture_output=True, text=True).stdout.splitlines()):
                        time.sleep(0.5)
                except BaseException:
                    exc_active = True
                    raise
                finally:
                    stop_controlled_fixture(root, strict=not exc_active)
            else:
                flags.append('--validation-quit')
                (root / 'system-state.json').unlink(missing_ok=True)
                with (output / (args.action + '.stdout.jsonl')).open('w') as stdout, (output / (args.action + '.stderr.log')).open('w') as stderr:
                    process = subprocess.Popen([str(Path(manifest['app']) / 'Contents/MacOS/MagicCode'), *flags],
                        cwd=root, env={'HOME': str(root), 'PATH': '/usr/bin:/bin', 'SHELL': '/bin/zsh', 'LANG': 'zh_CN.UTF-8'}, stdout=stdout, stderr=stderr)
                    exc_active = False
                    try:
                        assert process.wait(timeout=20) == 0
                        found = state(manifest)
                        assert found['bundle'] == manifest['bundle'] and found['root'] == str(root)
                        assert found['phase'] == 'ready' and found['isCurrent']
                        assert found.get('notificationWritesAllowed') is False and found.get('loginWritesAllowed') is False
                        # 两格各说各的：系统那格读原始授权（新身份 0=未问过）；偏好那格「提醒我」默认开。
                        assert found.get('notificationAuthorizationStatus') == 0
                        assert found.get('notificationPreference') is True
                        assert not (root / 'system-notification-requests.json').exists()
                        write(output / 'read-only-state.json', found)
                    except BaseException:
                        exc_active = True
                        raise
                    finally:
                        try:
                            if process.poll() is None: process.kill(); process.wait(timeout=5)
                        except (OSError, subprocess.TimeoutExpired):
                            pass
                        stop_controlled_fixture(root, strict=not exc_active)
        elif args.action == 'status': print(json.dumps(state(manifest), ensure_ascii=False, indent=2))
        elif args.action == 'grant':
            assert args.authorization and args.allow, 'requires explicit prior authorization reference and bounded capabilities'
            write(authorization, {'bundle': manifest['bundle'], 'allow': args.allow, 'authorization': args.authorization})
            write(output / 'authorization-record.json', json.loads(authorization.read_text()))
        elif args.action == 'revoke':
            found = state(manifest)
            granted = json.loads(authorization.read_text()).get('allow', []) if authorization.exists() else []
            if 'login' in granted:
                assert found.get('loginStatus') in [0, 3], 'restore authorized login item before revoking'
            if authorization.exists(): authorization.unlink()
        elif args.action == 'case':
            assert args.case
            if args.case == 'F': assert 'n7' in json.loads(authorization.read_text())['allow'], 'N7 requires separate authorization'
            case(root, args.case)
        elif args.action.startswith('restore-'):
            capability = 'notifications' if args.action == 'restore-notifications' else 'login'
            assert capability in json.loads(authorization.read_text())['allow'], 'restore uses system APIs and requires the same explicit authorization'
            command(root, args.action)
        elif args.action == 'quit':
            case(root, 'empty'); time.sleep(0.5); command(root, 'quit')
