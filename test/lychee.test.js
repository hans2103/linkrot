import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { readFileSync, mkdtempSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findLychee, checkLinks, parseLycheeJson, buildLycheeArgs, linkListHtml, rateLimited } from '../src/lychee.js';
import { LinkrotError } from '../src/errors.js';
import { startServer } from './helpers/server.js';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/lychee-output.json', import.meta.url), 'utf8'));

let hasLychee = true;
try {
  execFileSync('lychee', ['--version'], { stdio: 'ignore' });
} catch {
  hasLychee = false;
}

test('parseLycheeJson maps errors, timeouts, successes and drops excluded', () => {
  const urls = [
    'https://ok.example.org/',
    'https://x.example.org/bestaat-niet',
    'http://10.255.255.1/slow',
    'https://outlook.live.com/calendar/x',
  ];
  const map = parseLycheeJson(fixture, urls);
  assert.deepEqual([...map.keys()], urls.slice(0, 3));
  assert.deepEqual(map.get(urls[0]), { ok: true, code: null, text: '', timeout: false });
  assert.deepEqual(map.get(urls[1]), {
    ok: false,
    code: 404,
    text: 'Rejected status code: 404 Not Found',
    timeout: false,
  });
  assert.deepEqual(map.get(urls[2]), { ok: false, code: null, text: 'Timeout', timeout: true });
  assert.equal(map.has(urls[3]), false);
});

function fakeLychee(output) {
  const dir = mkdtempSync(join(tmpdir(), 'fake-lychee-'));
  const path = join(dir, 'lychee');
  writeFileSync(path, `#!/bin/sh\necho "${output}"\n`);
  chmodSync(path, 0o755);
  return path;
}

async function withEnv(value, fn) {
  const old = process.env.LINKROT_LYCHEE;
  process.env.LINKROT_LYCHEE = value;
  try {
    return await fn();
  } finally {
    if (old === undefined) delete process.env.LINKROT_LYCHEE;
    else process.env.LINKROT_LYCHEE = old;
  }
}

test('findLychee rejects a version older than 0.24.0', async () => {
  await withEnv(fakeLychee('lychee 0.23.0'), async () => {
    await assert.rejects(findLychee(), (err) => err instanceof LinkrotError && /0\.24/.test(err.message));
  });
});

test('findLychee accepts a fake 0.24.1', async () => {
  const path = fakeLychee('lychee 0.24.1');
  await withEnv(path, async () => {
    assert.deepEqual(await findLychee(), { path, version: '0.24.1' });
  });
});

test('findLychee throws an install hint when the binary is missing', async () => {
  await withEnv('/nonexistent/lychee', async () => {
    await assert.rejects(findLychee(), (err) => err instanceof LinkrotError && /brew install lychee/.test(err.message));
  });
});

test('checkLinks runs real lychee against a local server', { skip: !hasLychee }, async () => {
  const server = await startServer({ '/ok': { body: 'ok' } });
  try {
    const { path } = await findLychee();
    const cacheDir = mkdtempSync(join(tmpdir(), 'linkrot-cache-'));
    const good = `${server.url}/ok`;
    const bad = `${server.url}/missing`;
    const map = await checkLinks([good, bad], {
      lychee: path,
      cacheDir,
      userAgent: 'linkrot-test',
      excludes: [],
    });
    assert.equal(map.get(good).ok, true);
    assert.equal(map.get(bad).ok, false);
    assert.equal(map.get(bad).code, 404);
  } finally {
    await server.close();
  }
});

test('buildLycheeArgs passes basic auth scoped to the escaped origin', () => {
  const args = buildLycheeArgs('/tmp/urls.txt', {
    userAgent: 'ua',
    excludes: [],
    concurrency: 4,
    basicAuth: { origin: 'https://example.org:8443', credentials: 'user:pass' },
  });
  const i = args.indexOf('--basic-auth');
  assert.notEqual(i, -1);
  assert.equal(args[i + 1], '^https://example\\.org:8443(/|$) user:pass');
  assert.equal(args.at(-1), '/tmp/urls.txt');
  assert.equal(buildLycheeArgs('/x', { userAgent: 'ua', excludes: [] }).includes('--basic-auth'), false);
});

test('checkLinks keeps trailing punctuation: 404s ending in "." and ")" are reported', { skip: !hasLychee }, async () => {
  const server = await startServer({ '/foo': { body: 'ok' }, '/bar': { body: 'ok' }, '/q': { body: 'ok' } });
  try {
    const { path } = await findLychee();
    const cacheDir = mkdtempSync(join(tmpdir(), 'linkrot-cache-'));
    const dot = `${server.url}/foo.`;
    const paren = `${server.url}/bar)`;
    const query = `${server.url}/q?a=1&b=%22x%22`;
    const map = await checkLinks([dot, paren, query], { lychee: path, cacheDir, userAgent: 'linkrot-test', excludes: [] });
    assert.equal(map.get(dot).ok, false);
    assert.equal(map.get(dot).code, 404);
    assert.equal(map.get(paren).ok, false);
    assert.equal(map.get(paren).code, 404);
    assert.equal(map.get(query).ok, true);
    assert.ok(server.hits.includes('/foo.'), server.hits.join());
    assert.ok(server.hits.includes('/bar)'), server.hits.join());
  } finally {
    await server.close();
  }
});

test('buildLycheeArgs keeps failures out of the cache', () => {
  const args = buildLycheeArgs('/tmp/urls.html', { userAgent: 'ua', excludes: [] });
  const i = args.indexOf('--cache-exclude-status');
  assert.notEqual(i, -1);
  assert.equal(args[i + 1], '400..');
  assert.ok(args.includes('--cache'));
});

test('linkListHtml writes one escaped anchor per URL', () => {
  assert.equal(
    linkListHtml(['https://a.example/x.', 'https://a.example/q?a=1&b="<>"']),
    '<a href="https://a.example/x."></a>\n<a href="https://a.example/q?a=1&amp;b=&quot;&lt;&gt;&quot;"></a>\n',
  );
});

// Answers 429 to every request that comes within `gap` ms of the previous one, like nginx' limit_req.
async function startRateLimitedServer(gap) {
  let last = 0;
  let refused = 0;
  const server = createServer((req, res) => {
    const now = Date.now();
    const tooSoon = now - last < gap;
    if (tooSoon) refused++;
    else last = now;
    res.writeHead(tooSoon ? 429 : req.url === '/missing' ? 404 : 200);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    refused: () => refused,
    close: () => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

test('checkLinks checks links answered with 429 again, slowly', { skip: !hasLychee }, async () => {
  const server = await startRateLimitedServer(250);
  try {
    const { path } = await findLychee();
    const cacheDir = mkdtempSync(join(tmpdir(), 'linkrot-cache-'));
    const good = Array.from({ length: 12 }, (_, i) => `${server.url}/page-${i}`);
    const bad = `${server.url}/missing`;
    const map = await checkLinks([...good, bad], {
      lychee: path,
      cacheDir,
      userAgent: 'linkrot-test',
      excludes: [],
      slowInterval: '400ms',
    });
    assert.ok(server.refused() > 0, 'the first round should hit the limit');
    assert.deepEqual(good.filter((url) => !map.get(url).ok), []);
    assert.equal(map.get(bad).code, 404);
  } finally {
    await server.close();
  }
});

test('rateLimited picks only 429s, and not from hosts that always block bots', () => {
  const result = (code) => ({ ok: code === null, code, text: '', timeout: false });
  const results = new Map([
    ['https://shop.example/a', result(429)],
    ['https://shop.example/b', result(404)],
    ['https://shop.example/c', result(null)],
    ['https://www.facebook.com/x', result(429)],
    ['https://notfacebook.com/x', result(429)],
  ]);
  assert.deepEqual(rateLimited(results), ['https://shop.example/a', 'https://notfacebook.com/x']);
});

test('buildLycheeArgs limits each host only when an interval is given', () => {
  const slow = buildLycheeArgs('/x', { userAgent: 'ua', excludes: [], hostInterval: '1500ms' });
  assert.equal(slow[slow.indexOf('--host-concurrency') + 1], '1');
  assert.equal(slow[slow.indexOf('--host-request-interval') + 1], '1500ms');
  assert.equal(buildLycheeArgs('/x', { userAgent: 'ua', excludes: [] }).includes('--host-concurrency'), false);
});
