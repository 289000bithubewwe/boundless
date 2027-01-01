import base64
import json
import subprocess

repo = '289000bithubewwe/boundless'


def gh(*args, **kwargs):
    return subprocess.check_output(['gh', *args], text=True, **kwargs)


def update(path, fn, message):
    info = json.loads(gh('api', f'repos/{repo}/contents/{path}?ref=main'))
    text = base64.b64decode(info['content']).decode('utf-8')
    new = fn(text)
    if new == text:
        print('unchanged', path)
        return
    payload = {'message': message, 'content': base64.b64encode(new.encode('utf-8')).decode('ascii'), 'sha': info['sha'], 'branch': 'main'}
    with open('/tmp/polish.json', 'w') as f:
        json.dump(payload, f)
    subprocess.run(['gh', 'api', '--method', 'PUT', f'repos/{repo}/contents/{path}', '--input', '/tmp/polish.json'], check=True)
    print('updated', path)


section = '''### 🌌 boundless 生态仓库（联动入口）

| 仓库 | 内容 |
| --- | --- |
| **boundless**（本仓库） | 最新版 v1.5.0 主仓库：Rust 原生桌面工作台 + 完整源码 + Releases 安装包 |
| [boundless-legacy](https://github.com/289000bithubewwe/boundless-legacy) | 🏛 老版本档案馆：v1.0 → v1.5 版本时间线、工程档案、源码入口与迁移指南 |
| [boundless-learn](https://github.com/289000bithubewwe/boundless-learn) | 🎓 学习教学与源码注解：9 条源码阅读主线、7 个版本课程、12 个动手练习与自检清单 |
| [boundless-modules](https://github.com/289000bithubewwe/boundless-modules) | 🧩 模块拆分：31 个 Rust 模块、27 个前端模块、API 面与 Plugin SDK 全图 |
| [boundless-skills](https://github.com/289000bithubewwe/boundless-skills) | 🎯 技能中枢：单插件自动路由、离线知识包清单与 SKILL.md 创作指南 |
| [个人主页](https://github.com/289000bithubewwe) | ✨ 作者 GitHub 主页与项目全景 |

'''


def fix_readme(text):
    if '### 🌌 boundless 生态仓库' in text:
        return text
    marker = '### v1.3.0 更新要点'
    if marker in text:
        return text.replace(marker, section + marker, 1)
    return text + '\n' + section


def fix_template(text):
    return text.replace('`test/v15.test.mjs`', 'test/v15.test.mjs')


update('README.md', fix_readme, 'docs: add ecosystem repository constellation to README')
update('.github/ci-release.ps1', fix_template, 'ci: clean test path escaping in v1.5.0 release notes')

meta = json.loads(gh('api', f'repos/{repo}/contents/.github/polish.py?ref=main'))
with open('/tmp/del.json', 'w') as f:
    json.dump({'message': 'chore: remove polish script', 'sha': meta['sha'], 'branch': 'main'}, f)
subprocess.run(['gh', 'api', '--method', 'DELETE', f'repos/{repo}/contents/.github/polish.py', '--input', '/tmp/del.json'], check=True)
print('polish complete')
