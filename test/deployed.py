"""Smoke test a live bridge without logging credentials or real chat titles."""
import base64
import json
import os
import pathlib
import sys
import time
import urllib.error
import urllib.request

settings = dict(line.strip().split('=', 1) for line in pathlib.Path(sys.argv[1]).read_text().splitlines())
origin = settings['BRIDGE_ORIGIN']
base = origin + '/chat-bridge/'
authorization = 'Basic ' + base64.b64encode(('bridge:' + settings['BRIDGE_WEB_PASSWORD']).encode()).decode()

def request(path, payload=None, mutation_origin=None, authenticated=True):
    headers = {'X-Chat-Bridge': '1'} if path.startswith('api/') else {}
    if authenticated:
        headers['Authorization'] = authorization
    if payload is not None:
        headers['Origin'] = origin if mutation_origin is None else mutation_origin
        headers['Content-Type'] = 'application/json'
    req = urllib.request.Request(base + path, headers=headers,
        data=None if payload is None else json.dumps(payload).encode())
    with urllib.request.urlopen(req, timeout=85) as response:
        value = response.read()
        return json.loads(value) if path.startswith('api/') else value

def expect_error(code, callback):
    try:
        callback()
    except urllib.error.HTTPError as e:
        if e.code == code:
            return
        detail = json.loads(e.read()).get('error', '')
        raise RuntimeError(f'expected {code}; received {e.code}: {detail}') from None
    raise AssertionError(f'expected {code}')

expect_error(401, lambda: request('', authenticated=False))
assert '继续 ChatGPT 项目和聊天'.encode() in request('')
assert 'function switchTab'.encode() in request('app.js')
expect_error(403, lambda: request('api/threads', {'text':'do not send'}, 'https://example.invalid'))
print('HTTPS page, assets, login and origin check passed', flush=True)
try:
    status = request('api/status')
    print('Mac is online:', status['online'], 'read-only:', status['readOnly'], flush=True)
    threads = request('api/threads')['threads']
    print('Visible Codex conversations:', len(threads), flush=True)
    if threads:
        first = request('api/threads/' + threads[0]['id'])
        print('Existing thread loaded:', first['thread']['id'] == threads[0]['id'],
            'turns:',len(first['turns']), 'visible messages:',sum(len(t['messages']) for t in first['turns']), flush=True)
    if os.getenv('BRIDGE_TEST_TURN') == '1':
        marker = 'tulip-' + os.urandom(4).hex()
        test_thread = request('api/threads', {'text': '桥接验证：记住代号 ' + marker +
            '，现在只回复 OK。不要调用工具或修改任何文件。'})['id']
        print('Disposable test thread:', test_thread, flush=True)
        def wait_reply(turn_count):
            for _ in range(25):
                page = request('api/threads/' + test_thread)
                turns = page['turns']
                if len(turns) >= turn_count and turns[-1]['status'] != 'inProgress' and not page['running']:
                    if turns[-1]['status'] != 'completed':
                        raise RuntimeError('Codex test turn ' + turns[-1]['status'])
                    return '\n'.join(m['text'] for m in turns[-1]['messages'] if m['role'] == 'assistant')
                time.sleep(2)
            raise TimeoutError('test conversation did not complete')
        assert 'OK' in wait_reply(1)
        time.sleep(2)
        request('api/threads/' + test_thread + '/messages', {'text': '只回复我刚才让你记住的代号。'})
        assert marker in wait_reply(2)
        print('New turn and resume on the same thread passed; previous context recalled', flush=True)
except urllib.error.HTTPError as e:
    detail = json.loads(e.read()).get('error', '')
    raise SystemExit(f'Bridge HTTP {e.code}: {detail}') from None
