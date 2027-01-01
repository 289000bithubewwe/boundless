import base64
import json
import re
import subprocess

repo = '289000bithubewwe/boundless'
url = 'https://github.com/289000bithubewwe/boundless/blob/main/docs/LEARNING_PATH.md'


def gh(*args, **kwargs):
    return subprocess.check_output(['gh', *args], text=True, **kwargs)


def fix(text):
    text = text.replace('$learningUrl', url)
    text = re.sub(r'[\t\\]test/v15\\.test\\.mjs', 'test/v15.test.mjs', text)
    return text

rel = json.loads(gh('api', f'repos/{repo}/releases/tags/v1.5.0'))
body = fix(rel['body'])
with open('/tmp/body.md', 'w', encoding='utf-8') as f:
    f.write(body)
subprocess.run(['gh', 'release', 'edit', 'v1.5.0', '--repo', repo, '--notes-file', '/tmp/body.md'], check=True)
print('release notes fixed')

info = json.loads(gh('api', f'repos/{repo}/contents/.github/ci-release.ps1?ref=main'))
text = base64.b64decode(info['content']).decode('utf-8')
new = fix(text)
if new != text:
    payload = {'message': 'ci: fix v1.5.0 release note templates', 'content': base64.b64encode(new.encode('utf-8')).decode('ascii'), 'sha': info['sha'], 'branch': 'main'}
    with open('/tmp/patch.json', 'w') as f:
        json.dump(payload, f)
    subprocess.run(['gh', 'api', '--method', 'PUT', f'repos/{repo}/contents/.github/ci-release.ps1', '--input', '/tmp/patch.json'], check=True)
    print('ci-release template fixed')

for path in ['.debug.txt', '.diag-result-53120722243.txt', '.ci-ping-ok', '.win-ping-ok', '.diag-result.txt', '.github/cleanup.py']:
    try:
        meta = json.loads(gh('api', f'repos/{repo}/contents/{path}?ref=main', stderr=subprocess.DEVNULL))
    except subprocess.CalledProcessError:
        continue
    payload = {'message': f'chore: remove temporary {path}', 'sha': meta['sha'], 'branch': 'main'}
    with open('/tmp/del.json', 'w') as f:
        json.dump(payload, f)
    subprocess.run(['gh', 'api', '--method', 'DELETE', f'repos/{repo}/contents/{path}', '--input', '/tmp/del.json'], check=True)
    print('removed', path)

print('cleanup complete')
