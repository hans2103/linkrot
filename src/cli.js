#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';
import { findLychee, checkLinks } from './lychee.js';
import { discoverSitemapPages } from './discover.js';
import { crawl } from './crawl.js';
import { classify } from './classify.js';
import { renderTerminal, renderMarkdown, renderJson, summaryLine } from './report.js';
import { notifyMail } from './notify/mail.js';
import { notifyGithub } from './notify/github.js';
import { notifyForgejo } from './notify/forgejo.js';
import { LinkrotError } from './errors.js';
import { VERSION, BUILD_DATE } from './version.js';

const HELP = `Usage: linkrot <url> [options]

Find dead links on a website. Pages come from the sitemap, or from crawling.

Options:
  --auth <user:pass>      Basic auth for the site (or LINKROT_AUTH)
  --crawl                 Follow links even when a sitemap exists
  --max-pages <n>         Stop after n pages (default 5000)
  --max-depth <n>         Maximum crawl depth (default 10)
  --concurrency <n>       Parallel page fetches (default 8)
  --exclude <regex>       Skip URLs matching the regex (repeatable)
  --format <format>       terminal (default), json or markdown
  --report <channel>      Send the result via github, forgejo or mail instead of stdout
  --fail-on-broken        Exit 1 on broken links even with a report channel
  --config <path>         Config file (default ./.linkrot.toml)
  -q, --quiet             No progress output and no report note
  -v, --verbose           Log every page, sitemap and link checked (stderr)
  -V, --version           Print the version
  -h, --help              Print this help

Exit codes: 0 nothing broken, 1 broken links found, 2 linkrot itself failed.
`;

const OPTIONS = {
  auth: { type: 'string' },
  crawl: { type: 'boolean' },
  'max-pages': { type: 'string' },
  'max-depth': { type: 'string' },
  concurrency: { type: 'string' },
  exclude: { type: 'string', multiple: true },
  format: { type: 'string' },
  report: { type: 'string' },
  'fail-on-broken': { type: 'boolean' },
  config: { type: 'string' },
  quiet: { type: 'boolean', short: 'q' },
  verbose: { type: 'boolean', short: 'v' },
  version: { type: 'boolean', short: 'V' },
  help: { type: 'boolean', short: 'h' },
};

async function mailNote(summary, report, opts) {
  const to = report.to.join(', ');
  const result = await notifyMail(summary, report, opts);
  if (result === 'sent') return `mail sent to ${to}`;
  if (result === 'recovered') return `all-clear mail sent to ${to}`;
  return 'no mail sent (nothing changed)';
}

const issueNote = (notify) => async (summary, report, opts) => {
  const { status, url } = await notify(summary, report, opts);
  if (status === 'created') return `issue opened: ${url}`;
  if (status === 'updated') return `issue updated: ${url}`;
  if (status === 'closed') return `issue closed: ${url}`;
  return 'issue unchanged';
};

function toInt(name, value) {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new LinkrotError(`--${name} needs a positive integer, got "${value}"`);
  return n;
}

function compileExcludes(patterns) {
  return patterns.map((pattern) => {
    try {
      return new RegExp(pattern);
    } catch (err) {
      throw new LinkrotError(`Invalid exclude regex "${pattern}": ${err.message}`);
    }
  });
}

function parseCli(argv) {
  try {
    return parseArgs({ args: argv, options: OPTIONS, allowPositionals: true });
  } catch (err) {
    throw new LinkrotError(`${err.message}\nRun linkrot --help for usage.`);
  }
}

function render(summary, format, color) {
  if (format === 'json') return renderJson(summary);
  if (format === 'markdown') return renderMarkdown(summary);
  return renderTerminal(summary, { color });
}

export async function main(argv, env = process.env, deps = {}) {
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const notifiers = {
    mail: deps.notifyMail ?? mailNote,
    github: deps.notifyGithub ?? issueNote(notifyGithub),
    forgejo: deps.notifyForgejo ?? issueNote(notifyForgejo),
  };

  try {
    const { values, positionals } = parseCli(argv);
    if (values.help) {
      stdout.write(HELP);
      return 0;
    }
    if (values.version) {
      stdout.write(`linkrot ${VERSION}${BUILD_DATE ? ` (${BUILD_DATE})` : ''}\n`);
      return 0;
    }
    if (positionals.length > 1) throw new LinkrotError(`Expected one url, got ${positionals.length}`);

    let config;
    try {
      config = await loadConfig({
      cwd: process.cwd(),
      configPath: values.config,
      env,
      cliArgs: {
        url: positionals[0],
        crawl: values.crawl,
        maxPages: toInt('max-pages', values['max-pages']),
        maxDepth: toInt('max-depth', values['max-depth']),
        concurrency: toInt('concurrency', values.concurrency),
        exclude: values.exclude,
        format: values.format,
        report: values.report,
        failOnBroken: values['fail-on-broken'],
        auth: values.auth,
      },
      });
    } catch (err) {
      if (err instanceof LinkrotError && err.message.startsWith('No url given')) {
        stderr.write(`linkrot: ${err.message}\n\n${HELP}`);
        return 2;
      }
      throw err;
    }

    const exclude = compileExcludes(config.exclude);
    const progress = !values.quiet && !values.verbose && stderr.isTTY;
    const logged = new Set();
    // One plain line per distinct kind+url: "<kind>  <status>  <url>[  <detail>]".
    const log = values.verbose
      ? (kind, status, url, detail) => {
          const key = `${kind} ${url}`;
          if (logged.has(key)) return;
          logged.add(key);
          stderr.write(`${kind.padEnd(7)}  ${String(status).padEnd(4)}  ${url}${detail ? `  ${detail}` : ''}\n`);
        }
      : () => {};
    const say = (text) => progress && stderr.write(`\r${text}\x1b[K`);
    const userAgent = `Mozilla/5.0 (compatible; linkrot/${VERSION}; +https://github.com/hans2103/linkrot)`;

    const lychee = await findLychee();
    const headers = config.auth
      ? { authorization: `Basic ${Buffer.from(config.auth).toString('base64')}` }
      : {};

    const startedAt = new Date();
    const t0 = Date.now();

    let sitemapPages = [];
    if (!config.crawl) sitemapPages = await discoverSitemapPages(new URL(config.url).origin, {
        userAgent,
        log,
        fetch: (url, options = {}) => fetch(url, { ...options, headers: { ...headers, ...options.headers } }),
      });

    const result = await crawl({
      startUrl: config.url,
      seeds: [...sitemapPages, ...config.seeds],
      follow: config.crawl || sitemapPages.length === 0,
      maxPages: config.maxPages,
      maxDepth: config.maxDepth,
      concurrency: config.concurrency,
      userAgent,
      headers,
      exclude,
      sitemapUrls: new Set(sitemapPages),
      log,
      onProgress: (n) => say(`Collecting pages… ${n}`),
    });

    // A failed start fetch has a string status; a server error means the site is down, not a dead link.
    const startStatus = result.pages.get(result.start)?.status;
    if (typeof startStatus === 'string') throw new LinkrotError(`cannot reach ${config.url}: ${startStatus}`);
    if (startStatus >= 500) throw new LinkrotError(`site unreachable: ${config.url} answered HTTP ${startStatus}`);

    if (values.verbose) {
      for (const url of result.refs.keys()) {
        if (!result.pages.has(url) && exclude.some((re) => re.test(url))) log('skip', 'skip', url, 'excluded');
      }
    }

    const toCheck = [...result.refs.keys()].filter((url) => !result.pages.has(url));
    say(`Checking links… (${toCheck.length})`);
    const checks = await checkLinks(toCheck, {
      lychee: lychee.path,
      cacheDir: config.stateDir,
      userAgent,
      excludes: config.exclude,
      concurrency: 16,
      basicAuth: config.auth ? { origin: result.origin, credentials: config.auth } : undefined,
    });
    if (progress) stderr.write('\r\x1b[K');

    const { broken, doubt, linkCount } = classify(result, checks, { exclude });
    const summary = {
      site: result.origin,
      startedAt: startedAt.toISOString(),
      durationMs: Date.now() - t0,
      pageCount: result.pages.size,
      linkCount,
      truncated: result.truncated,
      broken,
      doubt,
    };

    if (values.verbose) {
      const verdict = new Map([...broken.map((f) => [f.url, 'broken']), ...doubt.map((f) => [f.url, 'doubt'])]);
      const findings = new Map([...broken, ...doubt].map((f) => [f.url, f]));
      const link = (url, status, pages) => {
        const label = verdict.get(url);
        const on = pages.length > 0 ? `on ${pages.length} ${pages.length === 1 ? 'page' : 'pages'}` : '';
        log('link', status, url, [label, on].filter(Boolean).join('  '));
      };
      for (const [url, check] of checks) {
        const f = findings.get(url);
        const pages = f?.pages ?? [...new Set((result.refs.get(url) ?? []).map((r) => r.page))];
        const status = check.timeout ? 'timeout' : check.code ?? (check.ok ? 'ok' : 'ERR');
        link(url, status, pages);
      }
      // Crawled pages that failed never went through lychee.
      for (const f of [...broken, ...doubt]) {
        if (!result.pages.has(f.url)) continue;
        link(f.url, f.code ?? (f.text === 'timeout' ? 'timeout' : 'ERR'), f.pages);
      }
      log('done', '—', summaryLine(summary));
    }

    if (config.report) {
      const note = await notifiers[config.report.channel](summary, config.report, { stateDir: config.stateDir, env });
      if (note && !values.quiet) stderr.write(`${note}\n`);
      return config.failOnBroken && broken.length > 0 ? 1 : 0;
    }

    stdout.write(render(summary, config.format, Boolean(stdout.isTTY)) + '\n');
    return broken.length > 0 ? 1 : 0;
  } catch (err) {
    if (err instanceof LinkrotError) stderr.write(`linkrot: ${err.message}\n`);
    else stderr.write(`${err.stack ?? err}\n`);
    return 2;
  }
}

/**
 * A Bun-compiled binary puts the runtime flags from BUN_OPTIONS (e.g. "--smol", set in some
 * cloud sandboxes) into argv, where they would be read as linkrot options. Drop them.
 */
export function stripRuntimeArgs(args, bunOptions = '') {
  const flags = new Set(String(bunOptions).split(/\s+/).filter((t) => t.startsWith('-')));
  if (flags.size === 0) return args;
  const out = [...args];
  for (const flag of flags) {
    const i = out.indexOf(flag);
    if (i !== -1) out.splice(i, 1);
  }
  return out;
}

function isDirectRun() {
  if (import.meta.main === true) return true;
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  // exitCode, not process.exit: piped stdout may still be flushing.
  process.exitCode = await main(stripRuntimeArgs(process.argv.slice(2), process.env.BUN_OPTIONS), process.env);
}
