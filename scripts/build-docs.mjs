import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const output = process.argv[2] && path.resolve(process.argv[2]);
if (!output || fs.existsSync(output)) throw new Error('Provide a new output directory.');
const repository = process.env.GITHUB_REPOSITORY || 'noodlemind/adaptive-engineering';
if (!/^[\w.-]+\/[\w.-]+$/.test(repository)) throw new Error('Invalid repository identity.');
const source = `https://github.com/${repository}/blob/main`;
const repositoryName = repository.split('/')[1];

// The sidebar, page headings, browser titles and search index all come from this table.
// Page: [source, destination, permalink, sidebar label, description, heading when it differs from the label].
const sections = [
  { title: 'Get Started', pages: [
    ['README.md', 'index.md', '/', 'Overview', 'Adaptive Engineering turns the coding agent you already use into an accountable engineer, with a deterministic harness around it.', 'Adaptive Engineering'],
    ['docs/getting-started.md', 'getting-started.md', '/getting-started/', 'Quickstart', 'Install ae, connect your coding host and run a first task.'],
    ['docs/adaptive-engineering.md', 'concept.md', '/concept/', 'How AE Works', 'The Engineer, the Harness, the delivery loop, and how capability and knowledge grow.'],
  ] },
  { title: 'Guides', pages: [
    ['docs/using-ae.md', 'using-ae.md', '/using-ae/', 'Daily Workflow', 'Ask for outcomes, read results, work with a team and troubleshoot.'],
    ['docs/hosts.md', 'hosts.md', '/hosts/', 'Supported Hosts', 'Setup, capabilities and limits for Claude Code, Codex, Cursor, Terminal and GitHub Copilot.'],
    ['docs/migration/ae.md', 'migration.md', '/migration/', 'Migrating to ae', 'Move from the older harness command and ~/.harness state.'],
  ] },
  { title: 'Reference', pages: [
    ['packages/ae/README.md', 'reference/cli.md', '/reference/cli/', 'CLI Reference', 'Every ae command, with output formats and exit codes.'],
    ['docs/reference/project-setup.md', 'reference/project-setup.md', '/reference/project-setup/', 'Project Setup & Trust', 'Repository initialization, project configuration, trust approval, Blink storage, API connections and boundary rules.'],
    ['docs/reference/plans-and-proof.md', 'reference/plans-and-proof.md', '/reference/plans-and-proof/', 'Plans & Gates', 'What a plan records, and how the implement gate, review and completion decide.'],
    ['docs/reference/verification.md', 'reference/verification.md', '/reference/verification/', 'Verification & Formal V&V', 'Behavioral checks, boundary audits, formal verification and product drives.'],
  ] },
];
const pages = sections.flatMap((section) => section.pages.map(([input, destination, permalink, label, description, title = label]) => (
  { input, destination, permalink, label, description, title, section: section.title }
)));
const permalinks = new Map(pages.map((page) => [page.input, page.permalink]));

// Published pages link to each other on the site; every other repository path links to GitHub.
// Fenced and inline code is copied unchanged.
function rewriteLinks(content, input) {
  return mapProse(content, (prose) => rewriteProse(prose, input));
}

function mapProse(content, transform) {
  return content.split(/(```[\s\S]*?```|`[^`\n]*`)/).map((part, index) => (index % 2 ? part : transform(part))).join('');
}

// Diagram images are copied into the site so they render there instead of linking to a GitHub page.
function rewriteImages(content, input) {
  return content.replace(/!\[([^\]]*)\]\(([^)\s]+)(\s+"[^"]*")?\)/g, (match, alt, href, title = '') => {
    if (/^[a-z][a-z0-9+.-]*:/i.test(href) || /^[#?]/.test(href)) return match;
    const [file, query] = href.split('?');
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(input), file));
    if (!resolved.startsWith('docs/diagrams/') || !/\.(svg|png|gif)$/i.test(resolved)) return match;
    const destination = path.join(output, 'assets', resolved);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(path.join(root, resolved), destination);
    return `![${alt}]({{ "/assets/${resolved}" | relative_url }}${query === undefined ? '' : `?${query}`}${title})`;
  });
}

function rewriteProse(content, input) {
  return rewriteImages(content, input).replace(/\]\(([^)\s]+)\)/g, (match, href) => {
    if (/^[a-z][a-z0-9+.-]*:/i.test(href) || /^[#?]/.test(href)) return match;
    const [target, anchor] = href.split('#');
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(input), target));
    if (resolved.startsWith('..')) return match;
    const suffix = anchor === undefined ? '' : `#${anchor}`;
    const permalink = permalinks.get(resolved);
    return permalink ? `]({{ "${permalink}" | relative_url }}${suffix})` : `](${source}/${resolved}${suffix})`;
  });
}

// Copied Markdown leaves the site, so its relative links become absolute GitHub links.
function absoluteLinks(content, input) {
  const absolute = (href, base) => {
    if (/^(?:[a-z][a-z0-9+.-]*:|#)/i.test(href)) return href;
    const [target, anchor] = href.split('#');
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(input), target));
    return resolved.startsWith('..') ? href : `${base}/${resolved}${anchor === undefined ? '' : `#${anchor}`}`;
  };
  return mapProse(content, (prose) => prose
    .replace(/(!\[[^\]]*\]\()([^)\s]+)/g, (match, open, href) => open + absolute(href, source.replace('/blob/', '/raw/')))
    .replace(/(\]\()([^)\s]+)/g, (match, open, href) => open + absolute(href, source)));
}

function git(...args) {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : '';
}

// A shallow clone dates every file to its oldest fetched commit, so it yields no date.
const hasHistory = git('rev-parse', '--is-shallow-repository') === 'false';
const lastUpdated = (input) => (hasHistory ? git('log', '-1', '--format=%cs', '--', input) : '');

function plainText(markdown) {
  return markdown
    .replace(/<\/?(?:details|summary|br)\b[^>]*>/gi, ' ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s*\|?[\s:|-]+\|\s*$/gm, ' ')
    .replace(/^\s*(?:[-*>]|\d+\.)\s+/gm, '')
    .replace(/\*\*|`/g, '')
    .replace(/(^|[\s(])\*([^*\s][^*\n]*)\*/gm, '$1$2')
    .replace(/\|/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// One search record per h2/h3 section. Anchors repeat the kramdown GFM heading ids Jekyll generates.
function searchRecords(page, body) {
  const seen = new Map();
  const records = [{ heading: '', anchor: '', lines: [] }];
  let fence = false;
  let diagram = false;
  for (const line of body.split('\n')) {
    if (/^\s*```/.test(line)) {
      fence = !fence;
      diagram = fence && /```mermaid/.test(line);
      continue;
    }
    const heading = !fence && /^(#{1,6}) (.+)$/.exec(line);
    if (heading) {
      // kramdown would put the link target into the heading id.
      if (heading[2].includes('](')) throw new Error(`${page.input}: move the link out of the heading "${heading[2]}".`);
      const slug = heading[2].trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- \t]/gu, '').replace(/[ \t]/g, '-');
      const count = seen.get(slug) ?? 0;
      seen.set(slug, count + 1);
      if (heading[1].length === 2 || heading[1].length === 3) {
        records.push({ heading: plainText(heading[2]), anchor: count ? `${slug}-${count}` : slug, lines: [] });
        continue;
      }
    }
    if (!diagram) records.at(-1).lines.push(line);
  }
  return records.map(({ heading, anchor, lines }) => ({
    title: page.title,
    section: page.section,
    url: anchor ? `${page.permalink}#${anchor}` : page.permalink,
    heading,
    text: heading ? plainText(lines.join('\n')) : `${page.description} ${plainText(lines.join('\n'))}`.trim(),
  }));
}

function write(destination, content) {
  const file = path.join(output, destination);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

fs.cpSync(path.join(root, 'docs/site'), output, { recursive: true });
const searchIndex = [];
for (const page of pages) {
  const markdown = fs.readFileSync(path.join(root, page.input), 'utf8').replace(/\r\n/g, '\n');
  // The layout renders the heading above the page details, so the source heading is dropped here.
  if (!/^# .+\n/.test(markdown)) throw new Error(`${page.input} must start with a "# " heading.`);
  const body = markdown.replace(/^# .+\n+/, '');
  const frontMatter = {
    layout: 'default',
    title: page.title,
    description: page.description,
    permalink: page.permalink,
    source_path: page.input,
    markdown_path: `/raw/${page.destination}`,
    last_updated: lastUpdated(page.input),
  };
  const yaml = Object.entries(frontMatter).filter(([, value]) => value).map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join('\n');
  write(page.destination, `---\n${yaml}\n---\n\n${rewriteLinks(body, page.input)}`);
  write(`raw/${page.destination}`, `# ${page.title}\n\n${absoluteLinks(body, page.input)}`);
  searchIndex.push(...searchRecords(page, body));
}
write('search-index.json', JSON.stringify(searchIndex));
write('_data/navigation.json', JSON.stringify(sections.map((section) => ({
  title: section.title,
  pages: pages.filter((page) => page.section === section.title).map(({ label, permalink }) => ({ label, url: permalink })),
})), null, 2));
// GitHub Pages otherwise turns front-matter-free Markdown under raw/ into rendered pages.
write('_config.yml', `title: Adaptive Engineering
repository: ${repository}
baseurl: /${repositoryName}
markdown: kramdown
optional_front_matter:
  enabled: false
exclude: [README.md]
`);
console.log(output);
