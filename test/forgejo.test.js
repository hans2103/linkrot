import { test } from 'node:test';
import assert from 'node:assert/strict';
import { notifyForgejo } from '../src/notify/forgejo.js';
import { renderMarkdown } from '../src/report.js';
import { LinkrotError } from '../src/errors.js';
import { USER_AGENT } from '../src/version.js';

const finding = (url) => ({ url, code: 404, text: 'Not Found', pages: ['https://example.com/'] });
const summary = (urls) => ({
  site: 'https://example.com',
  startedAt: '2026-11-13T08:00:00.000Z',
  durationMs: 1000,
  pageCount: 3,
  linkCount: 9,
  truncated: false,
  broken: urls.map(finding),
  doubt: [],
});
const report = (over = {}) => ({ channel: 'forgejo', url: 'https://code.example.org/', repo: 'owner/name', token: 'tok', label: 'linkrot', ...over });
const MARKER = '<!-- linkrot:https://example.com -->';
const R = '/api/v1/repos/owner/name';

const json = (status, data) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

/** Fake fetch: `routes` maps "METHOD path" to a response, or to an array consumed one per call. */
function fakeFetch(routes) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method ?? 'GET';
    const key = `${method} ${u.pathname}`;
    calls.push({ method, host: u.host, path: u.pathname, query: u.searchParams, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined });
    let r = routes[key];
    if (Array.isArray(r)) r = r.shift();
    if (!r) throw new Error(`unexpected request ${key}`);
    return typeof r === 'function' ? r(u) : r;
  };
  return { fetch, calls };
}

const issue = (over = {}) => ({ number: 7, html_url: 'https://code.example.org/owner/name/issues/7', body: `${MARKER}\nold`, ...over });

test('broken and no open issue: looks up the label id and creates the issue with it', async () => {
  const { fetch, calls } = fakeFetch({
    [`GET ${R}/issues`]: json(200, []),
    [`GET ${R}/labels`]: json(200, [{ id: 3, name: 'other' }, { id: 12, name: 'linkrot' }]),
    [`POST ${R}/issues`]: json(201, { number: 1, html_url: 'https://code.example.org/owner/name/issues/1' }),
  });
  const s = summary(['https://x.test/a']);
  const result = await notifyForgejo(s, report(), { fetch });
  assert.deepEqual(result, { status: 'created', url: 'https://code.example.org/owner/name/issues/1' });
  const list = calls[0];
  assert.equal(list.host, 'code.example.org');
  assert.equal(list.query.get('state'), 'open');
  assert.equal(list.query.get('type'), 'issues');
  assert.equal(list.query.get('labels'), 'linkrot');
  assert.equal(list.query.get('limit'), '50');
  assert.equal(list.headers.Authorization, 'token tok');
  assert.deepEqual(calls.at(-1).body, { title: 'Broken links on https://example.com', body: renderMarkdown(s), labels: [12] });
});

test('label missing: created with color #b60205, its id used for the issue', async () => {
  const { fetch, calls } = fakeFetch({
    [`GET ${R}/issues`]: json(200, []),
    [`GET ${R}/labels`]: json(200, []),
    [`POST ${R}/labels`]: json(201, { id: 40, name: 'dead-links' }),
    [`POST ${R}/issues`]: json(201, { html_url: 'new' }),
  });
  await notifyForgejo(summary(['https://x.test/a']), report({ label: 'dead-links' }), { fetch });
  assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), [
    `GET ${R}/issues`, `GET ${R}/labels`, `POST ${R}/labels`, `POST ${R}/issues`,
  ]);
  assert.deepEqual(calls[2].body, { name: 'dead-links', color: '#b60205' });
  assert.deepEqual(calls[3].body.labels, [40]);
});

test('labels are paged: a full page asks for the next one', async () => {
  const full = Array.from({ length: 50 }, (_, i) => ({ id: i + 1, name: `l${i}` }));
  const { fetch, calls } = fakeFetch({
    [`GET ${R}/issues`]: json(200, []),
    [`GET ${R}/labels`]: [json(200, full), json(200, [{ id: 99, name: 'linkrot' }])],
    [`POST ${R}/issues`]: json(201, { html_url: 'new' }),
  });
  await notifyForgejo(summary(['https://x.test/a']), report(), { fetch });
  const pages = calls.filter((c) => c.path.endsWith('/labels')).map((c) => c.query.get('page'));
  assert.deepEqual(pages, ['1', '2']);
  assert.deepEqual(calls.at(-1).body.labels, [99]);
});

test('broken with open issue and changed body: PATCHes the body', async () => {
  const { fetch, calls } = fakeFetch({
    [`GET ${R}/issues`]: json(200, [issue()]),
    [`PATCH ${R}/issues/7`]: json(201, issue()),
  });
  const s = summary(['https://x.test/a']);
  const result = await notifyForgejo(s, report(), { fetch });
  assert.deepEqual(result, { status: 'updated', url: 'https://code.example.org/owner/name/issues/7' });
  assert.deepEqual(calls[1].body, { body: renderMarkdown(s) });
});

test('broken with identical body: noop', async () => {
  const s = summary(['https://x.test/a']);
  const { fetch, calls } = fakeFetch({ [`GET ${R}/issues`]: json(200, [issue({ body: renderMarkdown(s) })]) });
  assert.equal((await notifyForgejo(s, report(), { fetch })).status, 'noop');
  assert.equal(calls.length, 1);
});

test('nothing broken with open issue: comments and closes without state_reason', async () => {
  const { fetch, calls } = fakeFetch({
    [`GET ${R}/issues`]: json(200, [issue()]),
    [`POST ${R}/issues/7/comments`]: json(201, {}),
    [`PATCH ${R}/issues/7`]: json(201, issue()),
  });
  const result = await notifyForgejo(summary([]), report(), { fetch });
  assert.equal(result.status, 'closed');
  assert.deepEqual(calls[1].body, { body: 'All links OK again (2026-11-13).' });
  assert.deepEqual(calls[2].body, { state: 'closed' });
});

test('other sites and pull requests are ignored', async () => {
  const other = issue({ number: 3, body: '<!-- linkrot:https://other.test -->\nx' });
  const pr = issue({ number: 4, pull_request: {} });
  const { fetch } = fakeFetch({
    [`GET ${R}/issues`]: json(200, [other, pr]),
    [`GET ${R}/labels`]: json(200, [{ id: 1, name: 'linkrot' }]),
    [`POST ${R}/issues`]: json(201, { html_url: 'new' }),
  });
  assert.equal((await notifyForgejo(summary(['https://x.test/a']), report(), { fetch })).status, 'created');
});

test('base URL with a sub path is kept', async () => {
  const { fetch, calls } = fakeFetch({ ['GET /git/api/v1/repos/owner/name/issues']: json(200, []) });
  await notifyForgejo(summary([]), report({ url: 'https://example.org/git' }), { fetch });
  assert.equal(calls[0].path, '/git/api/v1/repos/owner/name/issues');
});

test('non-2xx response: LinkrotError with status and message', async () => {
  const { fetch } = fakeFetch({ [`GET ${R}/issues`]: json(401, { message: 'token is required' }) });
  await assert.rejects(
    notifyForgejo(summary([]), report(), { fetch }),
    (err) => err instanceof LinkrotError && /Forgejo GET/.test(err.message) && /401/.test(err.message) && /token is required/.test(err.message),
  );
});

test('sends the browser-style linkrot user agent, not a bare "linkrot"', async () => {
  const { fetch, calls } = fakeFetch({ [`GET ${R}/issues`]: json(200, []) });
  await notifyForgejo(summary([]), report(), { fetch });
  assert.equal(calls[0].headers['User-Agent'], USER_AGENT);
  assert.match(USER_AGENT, /^Mozilla\/5\.0 \(compatible; linkrot\/[^;]+; \+https:\/\/github\.com\/hans2103\/linkrot\)$/);
});

test('non-JSON error (proxy page): the error says it is not a Forgejo response', async () => {
  const { fetch } = fakeFetch({
    [`GET ${R}/issues`]: new Response('', { status: 403, statusText: 'Forbidden', headers: { server: 'cloudflare' } }),
  });
  await assert.rejects(
    notifyForgejo(summary([]), report(), { fetch }),
    (err) => err instanceof LinkrotError && /403 Forbidden \(not a Forgejo response; a proxy or Cloudflare rule/.test(err.message),
  );
});
