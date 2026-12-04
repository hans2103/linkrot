import { renderMarkdown } from '../report.js';

const MAX_BODY = 65536;
const CUT_BELOW = 65000;
const TRUNCATION_NOTE = '\n\n… report truncated; run linkrot locally for the full list.';

function fit(markdown) {
  if (markdown.length <= MAX_BODY) return markdown;
  const cut = markdown.lastIndexOf('\n', CUT_BELOW - 1);
  return markdown.slice(0, cut === -1 ? CUT_BELOW : cut) + TRUNCATION_NOTE;
}

/**
 * Keeps one issue per site up to date on an issue tracker: the open issue whose body carries
 * the `<!-- linkrot:<site> -->` marker. The forge-specific calls come from `forge`:
 *   listOpen()             open issues with the report label (pull requests already left out)
 *   create({title, body})  makes the issue, label included; resolves to its URL
 *   update(issue, body)    replaces the body
 *   close(issue, comment)  comments, then closes
 * Each issue needs `body` and `url`. Resolves to `{status, url}` where status is
 * 'created', 'updated', 'closed' or 'noop'.
 */
export async function syncIssue(summary, forge) {
  const markdown = renderMarkdown(summary);
  const marker = markdown.split('\n', 1)[0];
  const body = fit(markdown);

  const existing = (await forge.listOpen()).find((i) => typeof i.body === 'string' && i.body.includes(marker));

  if (summary.broken.length > 0) {
    if (!existing) {
      const url = await forge.create({ title: `Broken links on ${summary.site}`, body });
      return { status: 'created', url };
    }
    if (existing.body === body) return { status: 'noop', url: existing.url };
    await forge.update(existing, body);
    return { status: 'updated', url: existing.url };
  }

  if (!existing) return { status: 'noop', url: undefined };
  await forge.close(existing, `All links OK again (${summary.startedAt.slice(0, 10)}).`);
  return { status: 'closed', url: existing.url };
}
