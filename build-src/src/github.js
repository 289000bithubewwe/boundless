import { state, fmtCompact, fmtDateTime } from './state.js';

export class GithubError extends Error {
  constructor(message, { kind = 'api', status = 0, resetAt = 0 } = {}) {
    super(message);
    this.name = 'GithubError';
    this.kind = kind;
    this.status = status;
    this.resetAt = resetAt;
  }
}

function authHeaders(extra = {}) {
  const h = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    ...extra,
  };
  const token = (state.settings.githubToken || '').trim();
  if (token) h.Authorization = `Bearer ${token}`;
  return h;
}

function recordRate(res) {
  const remaining = res.headers.get('x-ratelimit-remaining');
  const limit = res.headers.get('x-ratelimit-limit');
  const reset = res.headers.get('x-ratelimit-reset');
  if (remaining !== null || limit !== null || reset !== null) {
    const rate = {
      remaining: remaining !== null ? Number(remaining) : null,
      limit: limit !== null ? Number(limit) : null,
      reset: reset !== null ? Number(reset) : 0,
      updatedAt: Date.now(),
    };
    state.github.rate = rate;
    return rate;
  }
  return state.github.rate;
}

function rateLimitError(rate, status) {
  const resetAt = rate?.reset ? rate.reset * 1000 : 0;
  const when = resetAt ? fmtDateTime(resetAt) : '稍后';
  return new GithubError(
    `GitHub API 速率限制已触发（${status}）。搜索接口未认证时约 10 次/分钟，填写 GitHub Token 后为 30 次/分钟。预计 ${when} 重置；可在右上角设置 → GitHub 中填写可选 Token。`,
    { kind: 'rate_limit', status, resetAt },
  );
}

function mapHttpError(status, rawMsg, rate) {
  if (status === 403 || status === 429) {
    const remaining = rate?.remaining;
    if (remaining === 0 || /rate limit/i.test(rawMsg || '')) return rateLimitError(rate, status);
    return new GithubError(`GitHub 拒绝了请求（${status}）：${rawMsg || '无权限访问该资源。'}`, { kind: 'forbidden', status });
  }
  if (status === 401) {
    return new GithubError('GitHub Token 无效或已过期（401）。请到 设置 → GitHub 检查 Token，或清空后使用匿名访问。', { kind: 'auth', status });
  }
  if (status === 404) {
    return new GithubError('未找到对应的 GitHub 资源（404）。请检查仓库名是否为 owner/repo 格式，或该仓库是否公开。', { kind: 'not_found', status });
  }
  if (status === 422) {
    return new GithubError(`GitHub 搜索语法或参数无效（422）：${rawMsg || '请调整搜索关键词。'}`, { kind: 'bad_request', status });
  }
  return new GithubError(`GitHub API 请求失败（${status}）：${rawMsg || '请稍后重试。'}`, { kind: 'api', status });
}

async function githubRequest(path, { method = 'GET', signal, rawAccept = '', raw = false } = {}) {
  let res;
  try {
    res = await fetch(`https://api.github.com${path}`, {
      method,
      headers: authHeaders(rawAccept ? { Accept: rawAccept } : {}),
      signal,
    });
  } catch (err) {
    if (signal?.aborted || err?.name === 'AbortError') {
      const e = new Error('GitHub 请求已取消');
      e.code = 'aborted';
      e.name = 'AbortError';
      throw e;
    }
    throw new GithubError('无法连接 GitHub API：请检查网络连接或代理设置后重试。', { kind: 'network' });
  }
  const rate = recordRate(res);
  if (!res.ok) {
    let rawMsg = '';
    try {
      const j = await res.json();
      rawMsg = j?.message || '';
    } catch {
      rawMsg = '';
    }
    throw mapHttpError(res.status, rawMsg, rate);
  }
  if (raw) {
    return await res.text();
  }
  try {
    return await res.json();
  } catch {
    throw new GithubError('GitHub 返回了无法解析的数据，请稍后重试。', { kind: 'parse' });
  }
}

export function githubErrorMessage(err) {
  if (err?.name === 'GithubError') return err.message;
  if (err?.code === 'aborted') return 'GitHub 请求已取消';
  return err?.message || 'GitHub 请求失败，请稍后重试。';
}

export function normalizeRepo(r) {
  if (!r || !r.full_name) return null;
  return {
    id: r.id || r.full_name,
    full_name: r.full_name,
    name: r.name || r.full_name.split('/')[1] || r.full_name,
    owner: r.owner?.login || r.full_name.split('/')[0] || '',
    description: r.description || '',
    stars: Number(r.stargazers_count) || 0,
    forks: Number(r.forks_count) || 0,
    openIssues: Number(r.open_issues_count) || 0,
    language: r.language || '',
    topics: Array.isArray(r.topics) ? r.topics.slice(0, 8) : [],
    license: r.license?.spdx_id || r.license?.name || '',
    archived: !!r.archived,
    updatedAt: r.updated_at || '',
    pushedAt: r.pushed_at || '',
    createdAt: r.created_at || '',
    homepage: r.homepage || '',
    htmlUrl: r.html_url || `https://github.com/${r.full_name}`,
    defaultBranch: r.default_branch || 'main',
    watchers: Number(r.subscribers_count ?? r.watchers_count) || 0,
  };
}

export function repoLine(r, idx) {
  const desc = (r.description || '无描述').replace(/\s+/g, ' ').slice(0, 150);
  return `${idx + 1}. ${r.full_name} ★${fmtCompact(r.stars)} ⑂${fmtCompact(r.forks)} ${r.language || '未知语言'}${r.archived ? '（已归档）' : ''} · 更新 ${String(r.pushedAt || r.updatedAt || '').slice(0, 10)}\n   描述：${desc}\n   链接：${r.htmlUrl}`;
}

export function validateRepoName(repo) {
  const s = String(repo || '').trim();
  if (!/^[\w.-]+\/[\w.-]+$/.test(s)) {
    throw new GithubError('仓库名格式应为 owner/repo（例如 deepseek-ai/DeepSeek-V3）。', { kind: 'bad_request' });
  }
  return s;
}

export async function searchRepos({ query, sort = 'best-match', minStars = 0, limit = 6, page = 1, signal } = {}) {
  let q = String(query || '').trim();
  if (!q) throw new GithubError('请输入要搜索的 GitHub 仓库关键词。', { kind: 'bad_request' });
  if (Number(minStars) > 0 && !/stars:/i.test(q)) q += ` stars:>=${Math.max(0, Math.floor(Number(minStars)))}`;
  const perPage = Math.min(12, Math.max(1, Math.floor(Number(limit) || 6)));
  const params = new URLSearchParams({ q, per_page: String(perPage), page: String(Math.max(1, Number(page) || 1)) });
  if (sort === 'stars' || sort === 'updated') {
    params.set('sort', sort === 'updated' ? 'updated' : 'stars');
    params.set('order', 'desc');
  }
  const data = await githubRequest(`/search/repositories?${params.toString()}`, { signal });
  const items = Array.isArray(data?.items) ? data.items.map(normalizeRepo).filter(Boolean) : [];
  return { total: Number(data?.total_count) || 0, incomplete: !!data?.incomplete_results, items };
}

export async function getRepo(repo, { signal } = {}) {
  const full = validateRepoName(repo);
  const data = await githubRequest(`/repos/${full}`, { signal });
  const normalized = normalizeRepo(data);
  if (!normalized) throw new GithubError('未获取到有效的仓库信息。', { kind: 'parse' });
  normalized.homepage = data.homepage || '';
  normalized.subscribers = Number(data.subscribers_count) || 0;
  return normalized;
}

export async function getReadme(repo, { signal, maxChars = 5000 } = {}) {
  const full = validateRepoName(repo);
  let text = '';
  try {
    text = await githubRequest(`/repos/${full}/readme`, {
      signal,
      rawAccept: 'application/vnd.github.raw+json',
      raw: true,
    });
  } catch (err) {
    if (err?.status === 404) return '';
    throw err;
  }
  text = String(text || '').replace(/\r\n/g, '\n');
  if (text.length > maxChars) return `${text.slice(0, maxChars)}\n\n…（README 过长，已截断）`;
  return text;
}

export async function searchIssues({ query, repo = '', stateFilter = 'open', limit = 6, signal } = {}) {
  let q = String(query || '').trim();
  if (!q && repo) q = 'is:issue';
  if (!q) throw new GithubError('请输入要搜索的 Issue / PR 关键词。', { kind: 'bad_request' });
  const st = ['open', 'closed', 'all'].includes(stateFilter) ? stateFilter : 'open';
  if (st === 'open' || st === 'closed') q += ` state:${st}`;
  if (repo) {
    const full = validateRepoName(repo);
    if (!/repo:/i.test(q)) q += ` repo:${full}`;
  }
  if (!/is:(issue|pr)/i.test(q)) q += ' is:issue';
  const perPage = Math.min(12, Math.max(1, Math.floor(Number(limit) || 6)));
  const params = new URLSearchParams({ q, per_page: String(perPage), sort: 'updated', order: 'desc' });
  const data = await githubRequest(`/search/issues?${params.toString()}`, { signal });
  const items = (Array.isArray(data?.items) ? data.items : []).map((it) => ({
    id: it.id || it.html_url,
    number: it.number,
    title: it.title || '(无标题)',
    htmlUrl: it.html_url || '',
    state: it.state || 'open',
    comments: Number(it.comments) || 0,
    createdAt: it.created_at || '',
    updatedAt: it.updated_at || '',
    author: it.user?.login || '',
    labels: Array.isArray(it.labels) ? it.labels.map((l) => (typeof l === 'string' ? l : l?.name)).filter(Boolean).slice(0, 5) : [],
    isPullRequest: !!it.pull_request,
    repoFullName: (() => {
      const m = String(it.repository_url || '').match(/repos\/(.+)$/);
      return m ? m[1] : '';
    })(),
  }));
  return { total: Number(data?.total_count) || 0, items };
}

export function githubToolDefs() {
  return [
    {
      type: 'function',
      function: {
        name: 'github_search_repos',
        description: '在 GitHub 搜索公开仓库，返回仓库全名、简介、Star 数、语言、更新时间与链接。适合找项目、对比生态、收集证据。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '搜索关键词，例如 "AI agent framework" 或 "topic:mcp"' },
            sort: { type: 'string', enum: ['best-match', 'stars', 'updated'], description: '排序方式，默认 best-match' },
            min_stars: { type: 'integer', description: '可选，最低 Star 数过滤' },
            limit: { type: 'integer', description: '返回数量，1-10，默认 6' },
          },
          required: ['query'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'github_get_repo',
        description: '读取指定 GitHub 仓库的详细信息，可选读取 README 摘要。仓库名必须为 owner/repo 格式。',
        parameters: {
          type: 'object',
          properties: {
            repo: { type: 'string', description: '仓库全名，例如 deepseek-ai/DeepSeek-V3' },
            include_readme: { type: 'boolean', description: '是否读取 README（默认 true）' },
          },
          required: ['repo'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'github_search_issues',
        description: '搜索 GitHub 上的 Issue 或 Pull Request，可用于了解项目已知问题、路线图与社区反馈。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '搜索关键词' },
            repo: { type: 'string', description: '可选，限定仓库 owner/repo' },
            state: { type: 'string', enum: ['open', 'closed', 'all'], description: 'Issue 状态，默认 open' },
            limit: { type: 'integer', description: '返回数量，1-10，默认 6' },
          },
          required: ['query'],
        },
      },
    },
  ];
}

export async function executeGithubTool(name, args, { signal } = {}) {
  const a = args && typeof args === 'object' ? args : {};
  if (name === 'github_search_repos') {
    const limit = Math.min(10, Math.max(1, Number(a.limit) || 6));
    const res = await searchRepos({ query: a.query, sort: a.sort, minStars: a.min_stars, limit, signal });
    const lines = res.items.map((r, i) => repoLine(r, i)).join('\n');
    return {
      ok: true,
      ui: { kind: 'repos', items: res.items, total: res.total, incomplete: res.incomplete, query: a.query || '' },
      modelText: res.items.length
        ? `GitHub 仓库搜索「${a.query}」共约 ${res.total} 个结果，返回前 ${res.items.length} 个：\n${lines}`
        : `GitHub 仓库搜索「${a.query}」没有找到结果（共 0 个）。请尝试更宽泛的关键词。`,
    };
  }
  if (name === 'github_get_repo') {
    const repo = await getRepo(a.repo, { signal });
    let readme = '';
    if (a.include_readme !== false) {
      readme = await getReadme(repo.full_name, { signal, maxChars: 5000 });
    }
    const lines = [
      `仓库：${repo.full_name}`,
      `描述：${repo.description || '无描述'}`,
      `链接：${repo.htmlUrl}`,
      `指标：★${repo.stars} · Fork ${repo.forks} · Open Issues ${repo.openIssues} · Watchers ${repo.watchers}`,
      `语言：${repo.language || '未知'} · License：${repo.license || '未标注'}${repo.archived ? ' · 已归档' : ''}`,
      `最近推送：${repo.pushedAt || '未知'} · 默认分支：${repo.defaultBranch}`,
      repo.topics.length ? `Topics：${repo.topics.join(', ')}` : '',
      repo.homepage ? `主页：${repo.homepage}` : '',
      readme ? `\nREADME 摘要（截断）：\n${readme}` : '\n（未读取到 README）',
    ].filter(Boolean);
    return { ok: true, ui: { kind: 'repo', repo, readme }, modelText: lines.join('\n') };
  }
  if (name === 'github_search_issues') {
    const limit = Math.min(10, Math.max(1, Number(a.limit) || 6));
    const res = await searchIssues({ query: a.query, repo: a.repo, stateFilter: a.state, limit, signal });
    const lines = res.items
      .map((it, i) => `${i + 1}. [${it.state === 'open' ? 'OPEN' : 'CLOSED'}] ${it.isPullRequest ? '[PR] ' : ''}${it.title} (#${it.number}) · ${it.repoFullName} · 评论 ${it.comments} · 更新 ${String(it.updatedAt).slice(0, 10)} · ${it.htmlUrl}`)
      .join('\n');
    return {
      ok: true,
      ui: { kind: 'issues', items: res.items, total: res.total, query: a.query || '' },
      modelText: res.items.length
        ? `GitHub Issue 搜索共约 ${res.total} 个结果，返回前 ${res.items.length} 个：\n${lines}`
        : 'GitHub Issue 搜索没有找到结果。',
    };
  }
  throw new GithubError(`未知的 GitHub 工具：${name}`, { kind: 'bad_request' });
}