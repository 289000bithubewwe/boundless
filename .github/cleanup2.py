import base64
import json
import subprocess

repo = '289000bithubewwe/boundless'


def gh(*args, **kwargs):
    return subprocess.check_output(['gh', *args], text=True, **kwargs)


def fix(text):
    return text.replace('\test/v15.test.mjs', 'test/v15.test.mjs')

rel = json.loads(gh('api', f'repos/{repo}/releases/tags/v1.5.0'))
body = fix(rel['body'])
with open('/tmp/body.md', 'w', encoding='utf-8') as f:
    f.write(body)
subprocess.run(['gh', 'release', 'edit', 'v1.5.0', '--repo', repo, '--notes-file', '/tmp/body.md'], check=True)
print('release notes tab fixed')

info = json.loads(gh('api', f'repos/{repo}/contents/.github/ci-release.ps1?ref=main'))
text = base64.b64decode(info['content']).decode('utf-8')
new = fix(text)
if new != text:
    payload = {'message': 'ci: remove tab escape from v1.5.0 release template', 'content': base64.b64encode(new.encode('utf-8')).decode('ascii'), 'sha': info['sha'], 'branch': 'main'}
    with open('/tmp/patch.json', 'w') as f:
        json.dump(payload, f)
    subprocess.run(['gh', 'api', '--method', 'PUT', f'repos/{repo}/contents/.github/ci-release.ps1', '--input', '/tmp/patch.json'], check=True)
    print('template fixed')

meta = json.loads(gh('api', f'repos/{repo}/contents/.github/cleanup2.py?ref=main'))
with open('/tmp/del.json', 'w') as f:
    json.dump({'message': 'chore: remove temporary cleanup2 script', 'sha': meta['sha'], 'branch': 'main'}, f)
subprocess.run(['gh', 'api', '--method', 'DELETE', f'repos/{repo}/contents/.github/cleanup2.py', '--input', '/tmp/del.json'], check=True)
print('cleanup2 complete')
