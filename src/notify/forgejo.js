import { LinkrotError } from '../errors.js';
import { syncIssue } from './issues.js';
import { failureMessage } from './http.js';
import { USER_AGENT } from '../version.js';

// Forgejo (and Gitea) cap list responses at 50 items by default; ask for that and page on.
const PAGE = 50;
const MAX_PAGES = 20;

/**
 * Keeps one Forgejo issue per site up to date, like the GitHub channel. Differences that matter:
 * issues take label ids (the label is looked up by name or created), closing has no reason,
 * and the token goes in `Authorization: token <t>`. Works against Gitea and Codeberg too.
 */
export async function notifyForgejo(summary, report, { fetch: doFetch = globalThis.fetch } = {}) {
  const label = report.label || 'linkrot';
  const base = `${report.url.replace(/\/+$/, '')}/api/v1/repos/${report.repo}`;
  const headers = {
    Authorization: `token ${report.token}`,
    Accept: 'application/json',
    'User-Agent': USER_AGENT,
    'Content-Type': 'application/json',
  };

  async function ok(method, path, payload) {
    const res = await doFetch(`${base}${path}`, { method, headers, body: payload === undefined ? undefined : JSON.stringify(payload) });
    if (res.ok) return res.json().catch(() => ({}));
    const message = await failureMessage(res, 'Forgejo');
    throw new LinkrotError(`Forgejo ${method} ${path} failed: ${res.status} ${message}`);
  }

  async function all(path) {
    const items = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const batch = await ok('GET', `${path}${path.includes('?') ? '&' : '?'}limit=${PAGE}&page=${page}`);
      if (!Array.isArray(batch)) break;
      items.push(...batch);
      if (batch.length < PAGE) break;
    }
    return items;
  }

  async function labelId() {
    const found = (await all('/labels')).find((l) => l.name === label);
    if (found) return found.id;
    return (await ok('POST', '/labels', { name: label, color: '#b60205' })).id;
  }

  return syncIssue(summary, {
    async listOpen() {
      const list = await all(`/issues?state=open&type=issues&labels=${encodeURIComponent(label)}`);
      return list.filter((i) => !i.pull_request).map((i) => ({ ...i, url: i.html_url }));
    },
    async create({ title, body }) {
      const id = await labelId();
      return (await ok('POST', '/issues', { title, body, labels: [id] })).html_url;
    },
    async update(issue, body) {
      await ok('PATCH', `/issues/${issue.number}`, { body });
    },
    async close(issue, comment) {
      await ok('POST', `/issues/${issue.number}/comments`, { body: comment });
      await ok('PATCH', `/issues/${issue.number}`, { state: 'closed' });
    },
  });
}
