const root = document.documentElement;
const base = root.dataset.base;
const darkQuery = matchMedia('(prefers-color-scheme: dark)');
const THEME_KEY = 'ae-docs-theme';

// Theme

const isDark = () => (root.dataset.theme ? root.dataset.theme === 'dark' : darkQuery.matches);

function setTheme(theme) {
  if (theme === 'system') delete root.dataset.theme;
  else root.dataset.theme = theme;
  try {
    if (theme === 'system') localStorage.removeItem(THEME_KEY);
    else localStorage.setItem(THEME_KEY, theme);
  } catch {}
  void renderDiagrams();
}

const themeMenu = document.getElementById('theme-menu');
themeMenu.querySelector(`[value="${root.dataset.theme || 'system'}"]`).checked = true;
themeMenu.addEventListener('change', (event) => setTheme(event.target.value));
darkQuery.addEventListener('change', () => { void renderDiagrams(); });

// Sidebar

const sidebar = document.getElementById('sidebar');
const currentPage = sidebar.querySelector('[aria-current="page"]');
function revealCurrentPage() {
  if (!currentPage) return;
  const overflow = currentPage.getBoundingClientRect().bottom - sidebar.getBoundingClientRect().bottom;
  if (overflow > 0) sidebar.scrollTop += overflow + sidebar.clientHeight / 3;
}
revealCurrentPage();
sidebar.addEventListener('toggle', revealCurrentPage);
matchMedia('(width >= 56rem)').addEventListener('change', () => {
  if (sidebar.matches(':popover-open')) sidebar.hidePopover();
});

// Copy page

const copyButton = document.querySelector('[data-copy-page]');
const copyLabel = copyButton.querySelector('[data-copy-label]');
const copyStatus = document.querySelector('[data-copy-status]');
let copyReset;

copyButton.addEventListener('click', async () => {
  const markdown = fetch(copyButton.dataset.copyPage).then((response) => {
    if (!response.ok) throw new Error(`Markdown request failed: ${response.status}`);
    return response.text();
  });
  let message = 'Copied';
  try {
    // Safari only allows the write inside the click, so the clipboard item takes the pending text.
    if (window.ClipboardItem) {
      const blob = markdown.then((text) => new Blob([text], { type: 'text/plain' }));
      await navigator.clipboard.write([new ClipboardItem({ 'text/plain': blob })]);
    } else {
      await navigator.clipboard.writeText(await markdown);
    }
  } catch {
    message = 'Copy failed';
  }
  copyLabel.textContent = message;
  copyStatus.textContent = message;
  copyButton.toggleAttribute('data-copied', message === 'Copied');
  clearTimeout(copyReset);
  copyReset = setTimeout(() => {
    copyLabel.textContent = 'Copy page';
    copyStatus.textContent = '';
    copyButton.removeAttribute('data-copied');
  }, 2000);
});

// Tables scroll inside a wrapper so the table keeps its semantics.

for (const table of document.querySelectorAll('.prose table')) {
  const wrapper = document.createElement('div');
  wrapper.className = 'table-wrapper';
  wrapper.tabIndex = 0;
  wrapper.setAttribute('role', 'region');
  let previous = table.previousElementSibling;
  while (previous && !/^H[2-4]$/.test(previous.tagName)) previous = previous.previousElementSibling;
  wrapper.setAttribute('aria-label', previous ? `Table: ${previous.textContent.trim()}` : 'Table');
  table.replaceWith(wrapper);
  wrapper.append(table);
}

// On this page

const toc = document.querySelector('.toc');
const headings = [...document.querySelectorAll('.prose :is(h2, h3)[id]')];

if (headings.length > 1) {
  const links = headings.map((heading) => {
    const link = document.createElement('a');
    link.href = `#${heading.id}`;
    link.textContent = heading.textContent;
    link.dataset.level = heading.tagName[1];
    const item = document.createElement('li');
    item.append(link);
    toc.querySelector('ul').append(item);
    return link;
  });
  const wideQuery = matchMedia('(width >= 78rem)');
  const syncOpen = () => { toc.open = wideQuery.matches; };
  wideQuery.addEventListener('change', syncOpen);
  syncOpen();
  toc.hidden = false;

  let active;
  let scheduled = false;
  const markActive = () => {
    scheduled = false;
    const line = parseFloat(getComputedStyle(root).scrollPaddingBlockStart) + 8;
    const atEnd = innerHeight + scrollY >= root.scrollHeight - 2;
    const index = atEnd && scrollY > 0
      ? headings.length - 1
      : Math.max(0, headings.findLastIndex((heading) => heading.getBoundingClientRect().top <= line));
    if (links[index] === active) return;
    active?.removeAttribute('aria-current');
    active = links[index];
    active.setAttribute('aria-current', 'true');
    if (!wideQuery.matches) return;
    const offset = active.getBoundingClientRect().top - toc.getBoundingClientRect().top;
    if (offset < 40 || offset > toc.clientHeight - 60) toc.scrollTop += offset - toc.clientHeight / 2;
  };
  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(markActive);
  };
  addEventListener('scroll', schedule, { passive: true });
  addEventListener('resize', schedule);
  markActive();
}

// Search

const search = document.getElementById('search');
const searchInput = search.querySelector('input');
const searchStatus = search.querySelector('.search-status');
const searchResults = search.querySelector('.search-results');
const isApple = /mac|iphone|ipad/i.test(navigator.userAgentData?.platform || navigator.platform);
const RESULT_LIMIT = 20;
let records;

for (const key of document.querySelectorAll('[data-shortcut]')) key.textContent = isApple ? '⌘K' : 'Ctrl K';

function loadIndex() {
  records ??= fetch(`${base}/search-index.json`).then((response) => {
    if (!response.ok) throw new Error(`Search index request failed: ${response.status}`);
    return response.json();
  }).catch((error) => {
    records = undefined;
    throw error;
  });
  return records;
}

function score(record, terms) {
  const title = record.title.toLowerCase();
  const heading = record.heading.toLowerCase();
  const text = record.text.toLowerCase();
  let total = 0;
  for (const term of terms) {
    const points = (heading.includes(term) ? 8 : 0)
      + (title.includes(term) ? (heading ? 2 : 10) : 0)
      + Math.min(text.split(term).length - 1, 4);
    if (!points) return 0;
    total += points;
  }
  const phrase = terms.join(' ');
  if (terms.length > 1 && text.includes(phrase)) total += 4;
  if ((heading || title).startsWith(phrase)) total += 6;
  return total;
}

function highlighted(className, text, terms) {
  const element = document.createElement('span');
  element.className = className;
  const pattern = new RegExp(`(${terms.map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'gi');
  text.split(pattern).forEach((part, index) => {
    if (index % 2) {
      const mark = document.createElement('mark');
      mark.textContent = part;
      element.append(mark);
    } else if (part) element.append(part);
  });
  return element;
}

function excerpt(text, terms) {
  const lower = text.toLowerCase();
  const hits = terms.map((term) => lower.indexOf(term)).filter((index) => index >= 0);
  const hit = hits.length ? Math.min(...hits) : 0;
  const start = hit > 60 ? text.indexOf(' ', hit - 60) + 1 : 0;
  return `${start ? '… ' : ''}${text.slice(start, start + 220)}`;
}

async function runSearch() {
  const query = searchInput.value.trim().toLowerCase();
  if (!query) {
    searchResults.replaceChildren();
    searchStatus.textContent = 'Search every page by title, heading or text.';
    return;
  }
  let index;
  try {
    index = await loadIndex();
  } catch {
    searchResults.replaceChildren();
    searchStatus.textContent = 'Search could not load. Check your connection and type again to retry.';
    return;
  }
  if (query !== searchInput.value.trim().toLowerCase()) return;
  const terms = query.split(/\s+/);
  const matches = index
    .map((record) => ({ record, points: score(record, terms) }))
    .filter(({ points }) => points)
    .sort((a, b) => b.points - a.points);
  searchResults.replaceChildren(...matches.slice(0, RESULT_LIMIT).map(({ record }) => {
    const link = document.createElement('a');
    link.href = base + record.url;
    const context = document.createElement('span');
    context.className = 'result-page';
    context.textContent = ` ${record.heading ? record.title : record.section}`;
    link.append(highlighted('result-title', record.heading || record.title, terms), context, highlighted('result-text', excerpt(record.text, terms), terms));
    const item = document.createElement('li');
    item.append(link);
    return item;
  }));
  searchResults.scrollTop = 0;
  if (!matches.length) searchStatus.textContent = `No results for “${searchInput.value.trim()}”.`;
  else if (matches.length > RESULT_LIMIT) searchStatus.textContent = `Top ${RESULT_LIMIT} of ${matches.length} results`;
  else searchStatus.textContent = `${matches.length} ${matches.length === 1 ? 'result' : 'results'}`;
}

function openSearch() {
  if (search.open) return;
  search.showModal();
  searchInput.select();
  loadIndex().catch(() => {});
  void runSearch();
}

document.querySelector('[data-search-open]').addEventListener('click', openSearch);
search.querySelector('[data-search-close]').addEventListener('click', () => search.close());
searchInput.addEventListener('input', () => { void runSearch(); });
search.addEventListener('click', (event) => {
  // The panel fills the dialog, so a click on the dialog itself is a click on the backdrop.
  if (event.target === search || event.target.closest('.search-results a')) search.close();
});
search.addEventListener('keydown', (event) => {
  // A search field spends the first Escape on clearing itself.
  if (event.key === 'Escape' && !event.isComposing) {
    event.preventDefault();
    search.close();
    return;
  }
  const links = [...searchResults.querySelectorAll('a')];
  if (event.key === 'Enter' && event.target === searchInput && links.length && !event.isComposing) {
    event.preventDefault();
    links[0].click();
  }
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
  event.preventDefault();
  const stops = [searchInput, ...links];
  const next = stops.indexOf(document.activeElement) + (event.key === 'ArrowDown' ? 1 : -1);
  stops[Math.min(Math.max(next, 0), stops.length - 1)].focus();
});
addEventListener('keydown', (event) => {
  if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    if (search.open) search.close();
    else openSearch();
  }
});

// Mermaid. With Rouge the language class sits on a wrapper div; without it, on the code element.

const diagramPalettes = {
  light: { background: '#faf9f5', primaryColor: '#f2f0e8', primaryTextColor: '#1c1c1a', primaryBorderColor: '#8a887e', secondaryColor: '#e9e6db', tertiaryColor: '#f6f4ed', clusterBkg: '#f6f4ed', clusterBorder: '#cfccc0', lineColor: '#63625b', textColor: '#1c1c1a', edgeLabelBackground: '#faf9f5' },
  dark: { background: '#141413', primaryColor: '#262623', primaryTextColor: '#ecebe6', primaryBorderColor: '#7b7a73', secondaryColor: '#30302c', tertiaryColor: '#1b1b19', clusterBkg: '#1b1b19', clusterBorder: '#3b3b37', lineColor: '#a3a29c', textColor: '#ecebe6', edgeLabelBackground: '#141413' },
};
const diagrams = [];
const DIAGRAM_MIN_SCALE = 0.75;
let mermaid;
let rendering = Promise.resolve();

function markScrollableDiagrams() {
  for (const { node } of diagrams) {
    if (node.scrollWidth > node.clientWidth) {
      node.tabIndex = 0;
      node.setAttribute('role', 'region');
      node.setAttribute('aria-label', 'Diagram, scrolls sideways');
    } else for (const name of ['tabindex', 'role', 'aria-label']) node.removeAttribute(name);
  }
}
addEventListener('resize', markScrollableDiagrams);

// Renders run one at a time, so a quick theme change cannot interleave with the previous one.
function renderDiagrams() {
  if (!mermaid) return rendering;
  rendering = rendering.then(async () => {
    const dark = isDark();
    for (const { node, source } of diagrams) {
      node.removeAttribute('data-processed');
      node.textContent = source;
    }
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      theme: 'base',
      fontFamily: getComputedStyle(document.body).fontFamily,
      themeVariables: { darkMode: dark, fontSize: '15px', ...diagramPalettes[dark ? 'dark' : 'light'] },
    });
    await mermaid.run({ nodes: diagrams.map(({ node }) => node), suppressErrors: true });
    // Fitting a wide diagram to the column makes its labels unreadable, so it scrolls instead.
    for (const { node } of diagrams) {
      const svg = node.querySelector('svg');
      if (!svg) continue;
      svg.style.minInlineSize = `${svg.viewBox.baseVal.width * DIAGRAM_MIN_SCALE}px`;
      // Mermaid numbers nodes in source order but draws nested groups first.
      const order = (element) => Number(/\d+$/.exec(element.id)?.[0] ?? Infinity);
      const first = [...svg.querySelectorAll('.node')].sort((a, b) => order(a) - order(b))[0]?.getBoundingClientRect();
      if (first) node.scrollLeft += first.left + first.width / 2 - node.getBoundingClientRect().left - node.clientWidth / 2;
    }
    markScrollableDiagrams();
  });
  return rendering;
}

const blocks = [...document.querySelectorAll('pre > code.language-mermaid, .language-mermaid pre > code')];
if (blocks.length) {
  ({ default: mermaid } = await import('https://cdn.jsdelivr.net/npm/mermaid@11.17.2/dist/mermaid.esm.min.mjs'));
  for (const code of blocks) {
    const node = document.createElement('div');
    node.className = 'mermaid';
    (code.closest('.language-mermaid:not(code)') || code.parentElement).replaceWith(node);
    diagrams.push({ node, source: code.textContent });
  }
  await renderDiagrams();
}
