import { LinkrotError } from '../errors.js';
import { syncIssue } from './issues.js';
import { failureMessage } from './http.js';
import { USER_AGENT } from '../version.js';

/**
 * Keeps one GitHub issue per site up to date: open issue with the report label whose body
 * carries the `<!-- linkrot:<site> -->` marker. Resolves to `{status, url}` where status is
 * 'created', 'updated', 'closed' or 'noop'.
 */
export async function notifyGithub(summary, report, { fetch: doFetch = globalThis.fetch, apiUrl = 'https://api.github.com' } = {}) {
  const label = report.label || 'linkrot';
  const base = `${apiUrl.replace(/\/+$/, '')}/repos/${report.repo}`;
  const headers = {
    Authorization: `Bearer ${report.token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': USER_AGENT,
    'Content-Type': 'application/json',
  };

  async function call(method, path, payload) {
    const res = await doFetch(`${base}${path}`, { method, headers, body: payload === undefined ? undefined : JSON.stringify(payload) });
    if (res.ok) return { status: res.status, data: await res.json().catch(() => ({})) };
    const message = await failureMessage(res, 'GitHub');
    return { status: res.status, error: new LinkrotError(`GitHub ${method} ${path} failed: ${res.status} ${message}`) };
  }
  async function ok(method, path, payload) {
    const r = await call(method, path, payload);
    if (r.error) throw r.error;
    return r.data;
  }

  return syncIssue(summary, {
    async listOpen() {
      const list = await ok('GET', `/issues?state=open&labels=${encodeURIComponent(label)}&per_page=100`);
      // The issues endpoint also lists pull requests; those never count.
      return list.filter((i) => !i.pull_request).map((i) => ({ ...i, url: i.html_url }));
    },
    async create({ title, body }) {
      const known = await call('GET', `/labels/${encodeURIComponent(label)}`);
      if (known.status === 404) await ok('POST', '/labels', { name: label, color: 'b60205' });
      else if (known.error) throw known.error;
      return (await ok('POST', '/issues', { title, body, labels: [label] })).html_url;
    },
    async update(issue, body) {
      await ok('PATCH', `/issues/${issue.number}`, { body });
    },
    async close(issue, comment) {
      await ok('POST', `/issues/${issue.number}/comments`, { body: comment });
      await ok('PATCH', `/issues/${issue.number}`, { state: 'closed', state_reason: 'completed' });
    },
  });
}
