'use strict';

const FEED_URL = './feed.xml';
const LEAD_MAX_LENGTH = 200;

const DROP_TAGS = 'script, style, noscript, template, iframe, object, embed, svg, math, link, meta, base';

const BLOCK_TAGS = new Set([
  'P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
  'LI', 'UL', 'OL', 'DL', 'DT', 'DD',
  'BLOCKQUOTE', 'PRE',
  'DIV', 'SECTION', 'ARTICLE', 'HEADER', 'FOOTER', 'ASIDE', 'MAIN',
  'TABLE', 'THEAD', 'TBODY', 'TFOOT', 'TR', 'TD', 'TH', 'HR',
]);

const BLOCK_PARAGRAPH = 'paragraph';
const BLOCK_FIGURE = 'figure';

const TAGS_PARAGRAPH_PATTERN = /^\[[^\]]*\]$/;
const NO_SPACE_BEFORE_PATTERN = /^[,.;:!?…)\]}»"']/;
const SENTENCE_PATTERN = /[^.!?…]+[.!?…]*/g;

const state = {
  articles: [],
  selected: new Set(),
  trigger: null,
  pageScrollY: 0,
  pageLocked: false,
};

const elements = {
  status: document.getElementById('feed-status'),
  list: document.getElementById('feed-list'),
  filters: document.getElementById('filter-list'),
  reset: document.getElementById('filter-reset'),
  dialog: document.getElementById('article-dialog'),
  dialogTitle: document.getElementById('article-dialog-title'),
  dialogChips: document.getElementById('article-dialog-chips'),
  dialogLead: document.getElementById('article-dialog-lead'),
  dialogText: document.getElementById('article-dialog-text'),
  dialogLink: document.getElementById('article-dialog-link'),
  dialogClose: document.getElementById('article-dialog-close'),
};

// Нативный фокус уходит в первую фокусируемую кнопку внизу и прокручивает разбор
// к концу, поэтому фокус ставим на сам диалог: разбор открывается с начала.
elements.dialog.tabIndex = -1;

function normalizeText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function safeLink(value) {
  const raw = normalizeText(value);
  if (!raw) return '';
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : '';
  } catch (error) {
    return '';
  }
}

function safeHttpsLink(value) {
  const href = safeLink(value);
  return href.startsWith('https://') ? href : '';
}

function truncateAtWord(text, maxLength) {
  if (text.length <= maxLength) return text;
  const cut = text.slice(0, maxLength);
  const lastSpace = cut.lastIndexOf(' ');
  const trimmed = lastSpace > 0 ? cut.slice(0, lastSpace) : cut;
  return trimmed.replace(/[\s,;:–—-]+$/u, '') + '…';
}

function summarizeParagraph(paragraph) {
  const sentences = (paragraph.match(SENTENCE_PATTERN) || [paragraph]).map((sentence) => sentence.trim()).filter(Boolean);
  if (!sentences.length) return '';
  let summary = sentences[0];
  if (summary.length < 80 && sentences.length > 1) {
    const pair = summary + ' ' + sentences[1];
    if (pair.length <= LEAD_MAX_LENGTH) summary = pair;
  }
  return truncateAtWord(summary, LEAD_MAX_LENGTH);
}

function readCaption(element) {
  const parts = [];
  let pending = '';

  const flush = () => {
    const text = normalizeText(pending);
    if (text) parts.push({ text, href: '' });
    pending = '';
  };

  const visit = (node) => {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === Node.TEXT_NODE) {
        pending += child.nodeValue;
        continue;
      }
      if (child.nodeType !== Node.ELEMENT_NODE) continue;
      if (child.tagName === 'A') {
        const text = normalizeText(child.textContent);
        if (!text) continue;
        const href = safeHttpsLink(child.getAttribute('href'));
        if (!href) {
          pending += text;
          continue;
        }
        flush();
        parts.push({ text, href });
        continue;
      }
      pending += child.textContent;
    }
  };

  visit(element);
  flush();
  return parts;
}

function readFigure(figure) {
  const images = Array.from(figure.children).filter((child) => child.tagName === 'IMG');
  const captions = Array.from(figure.children).filter((child) => child.tagName === 'FIGCAPTION');
  if (images.length !== 1 || captions.length !== 1) return null;

  const source = safeHttpsLink(images[0].getAttribute('src'));
  const alt = normalizeText(images[0].getAttribute('alt'));
  const caption = readCaption(captions[0]);
  if (!source || !alt || !caption.length) return null;

  return { type: BLOCK_FIGURE, source, alt, caption };
}

function splitContent(root) {
  const blocks = [];
  let pending = '';

  const append = (text) => {
    if (!text) return;
    const needsSpace = pending && !/\s$/.test(pending) && !/^\s/.test(text) && !NO_SPACE_BEFORE_PATTERN.test(text);
    pending += (needsSpace ? ' ' : '') + text;
  };

  const flush = () => {
    const text = normalizeText(pending);
    if (text) blocks.push({ type: BLOCK_PARAGRAPH, text });
    pending = '';
  };

  const visit = (node, topLevel) => {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === Node.TEXT_NODE) {
        append(child.nodeValue);
        continue;
      }
      if (child.nodeType !== Node.ELEMENT_NODE) continue;
      const tag = child.tagName.toUpperCase();
      if (tag === 'FIGURE') {
        flush();
        const figure = topLevel ? readFigure(child) : null;
        if (figure) blocks.push(figure);
        continue;
      }
      if (tag === 'BR') {
        flush();
        continue;
      }
      if (BLOCK_TAGS.has(tag)) {
        flush();
        visit(child, false);
        flush();
        continue;
      }
      append(child.textContent);
    }
  };

  visit(root, true);
  flush();
  return blocks;
}

function extractContent(descriptionHtml) {
  const doc = new DOMParser().parseFromString(descriptionHtml, 'text/html');
  for (const node of Array.from(doc.querySelectorAll(DROP_TAGS))) node.remove();

  const leadElement = doc.querySelector('p.lead');
  const lead = leadElement ? normalizeText(leadElement.textContent) : '';
  if (leadElement) leadElement.remove();

  const blocks = splitContent(doc.body);
  if (blocks.length && blocks[0].type === BLOCK_PARAGRAPH && TAGS_PARAGRAPH_PATTERN.test(blocks[0].text)) blocks.shift();

  return { lead, blocks };
}

function parseDate(value) {
  const raw = normalizeText(value);
  if (!raw) return null;
  const date = new Date(raw);
  return Number.isNaN(date.getTime()) ? null : date;
}

function formatDate(date) {
  return date.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
}

function readArticle(item) {
  const titleElement = item.querySelector('title');
  const title = normalizeText(titleElement ? titleElement.textContent : '');
  if (!title) return null;

  const linkElement = item.querySelector('link');
  const link = safeLink(linkElement ? linkElement.textContent : '');

  const categories = Array.from(item.querySelectorAll('category'))
    .map((category) => normalizeText(category.textContent))
    .filter(Boolean);

  const pubDateElement = item.querySelector('pubDate');
  const pubDate = parseDate(pubDateElement ? pubDateElement.textContent : '');

  const descriptionElement = item.querySelector('description');
  const content = extractContent(descriptionElement ? descriptionElement.textContent : '');
  const hasLead = Boolean(content.lead);
  const firstParagraph = content.blocks.find((block) => block.type === BLOCK_PARAGRAPH);
  const lead = hasLead ? content.lead : summarizeParagraph(firstParagraph ? firstParagraph.text : '');

  return {
    title,
    link,
    categories,
    lead,
    hasLead,
    blocks: content.blocks,
    publishedLabel: pubDate ? formatDate(pubDate) : '',
    publishedIso: pubDate ? pubDate.toISOString() : '',
  };
}

function parseFeed(xmlText) {
  const doc = new DOMParser().parseFromString(xmlText, 'application/xml');
  if (doc.querySelector('parsererror')) throw new Error('файл ленты не разбирается как XML');
  return Array.from(doc.querySelectorAll('channel > item')).map(readArticle).filter(Boolean);
}

function createChips(categories) {
  const list = document.createElement('ul');
  list.className = 'chips';
  for (const category of categories) {
    const chip = document.createElement('li');
    chip.className = 'chip';
    chip.textContent = category;
    list.append(chip);
  }
  return list;
}

function createCard(article) {
  const card = document.createElement('article');
  card.className = 'card';

  const heading = document.createElement('h2');
  heading.className = 'card-title';
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'card-open';
  button.textContent = article.title;
  heading.append(button);
  card.append(heading);

  if (article.categories.length) card.append(createChips(article.categories));

  if (article.lead) {
    const lead = document.createElement('p');
    lead.className = 'card-lead';
    lead.textContent = article.lead;
    card.append(lead);
  }

  if (article.publishedLabel) {
    const date = document.createElement('p');
    date.className = 'card-date';
    const time = document.createElement('time');
    time.dateTime = article.publishedIso;
    time.textContent = article.publishedLabel;
    date.append(time);
    card.append(date);
  }

  card.addEventListener('click', () => openArticle(article, button));
  return card;
}

function createCaption(parts) {
  const caption = document.createElement('figcaption');
  let previous = '';
  for (const part of parts) {
    if (previous && !NO_SPACE_BEFORE_PATTERN.test(part.text)) caption.append(' ');
    if (part.href) {
      const link = document.createElement('a');
      link.href = part.href;
      link.textContent = part.text;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      caption.append(link);
    } else {
      caption.append(part.text);
    }
    previous = part.text;
  }
  return caption;
}

function createContentBlock(block) {
  if (block.type === BLOCK_PARAGRAPH) {
    const paragraph = document.createElement('p');
    paragraph.textContent = block.text;
    return paragraph;
  }

  const figure = document.createElement('figure');
  figure.className = 'article-figure';
  const image = document.createElement('img');
  image.src = block.source;
  image.alt = block.alt;
  image.loading = 'lazy';
  figure.append(image, createCaption(block.caption));
  return figure;
}

function renderCards(articles) {
  elements.list.replaceChildren(...articles.map(createCard));
}

function renderFilters(categories) {
  const buttons = categories.map((category) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'filter';
    button.textContent = category;
    button.setAttribute('aria-pressed', 'false');
    button.addEventListener('click', () => toggleFilter(category, button));
    return button;
  });
  elements.filters.replaceChildren(...buttons);
}

function toggleFilter(category, button) {
  if (state.selected.has(category)) state.selected.delete(category);
  else state.selected.add(category);
  button.setAttribute('aria-pressed', String(state.selected.has(category)));
  updateView();
}

function resetFilters() {
  state.selected.clear();
  for (const button of elements.filters.querySelectorAll('.filter')) {
    button.setAttribute('aria-pressed', 'false');
  }
  updateView();
}

function updateView() {
  const selected = state.selected;
  const articles = selected.size
    ? state.articles.filter((article) => article.categories.some((category) => selected.has(category)))
    : state.articles;

  renderCards(articles);
  elements.reset.disabled = selected.size === 0;

  if (!state.articles.length) {
    elements.status.textContent = 'В ленте пока нет записей.';
    return;
  }
  if (!articles.length) {
    elements.status.textContent = 'Нет новостей с выбранными тегами. Сбросьте фильтры.';
    return;
  }
  elements.status.textContent = selected.size
    ? `Показано ${articles.length} из ${state.articles.length} по выбранным тегам.`
    : `Всего новостей: ${state.articles.length}.`;
}

function lockPage() {
  const root = document.documentElement;
  const scrollbarGap = Math.max(0, window.innerWidth - root.clientWidth);

  state.pageScrollY = window.scrollY;
  root.style.setProperty('--page-offset', `-${state.pageScrollY}px`);
  root.style.setProperty('--scrollbar-gap', `${scrollbarGap}px`);
  root.classList.add('modal-open');
  state.pageLocked = true;
}

function restoreAfterDialog() {
  if (!state.pageLocked) return;
  const root = document.documentElement;

  state.pageLocked = false;
  root.classList.remove('modal-open');
  root.style.removeProperty('--page-offset');
  root.style.removeProperty('--scrollbar-gap');
  window.scrollTo(0, state.pageScrollY);
  if (state.trigger && state.trigger.isConnected) state.trigger.focus({ preventScroll: true });
  state.trigger = null;
}

function openArticle(article, trigger) {
  state.trigger = trigger;

  elements.dialogTitle.textContent = article.title;
  if (article.categories.length) elements.dialogChips.replaceChildren(createChips(article.categories));
  else elements.dialogChips.replaceChildren();

  elements.dialogLead.textContent = article.hasLead ? article.lead : '';
  elements.dialogLead.hidden = !article.hasLead;

  elements.dialogText.replaceChildren(...article.blocks.map(createContentBlock));

  if (article.link) {
    elements.dialogLink.href = article.link;
    elements.dialogLink.hidden = false;
  } else {
    elements.dialogLink.removeAttribute('href');
    elements.dialogLink.hidden = true;
  }

  lockPage();
  elements.dialog.showModal();
  elements.dialog.scrollTop = 0;
  elements.dialog.focus();
}

function closeDialog() {
  elements.dialog.close();
  restoreAfterDialog();
}

function showError(error) {
  elements.status.textContent = `Не удалось загрузить ленту: ${error.message}.`;
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.className = 'button button-secondary';
  retry.textContent = 'Повторить';
  retry.addEventListener('click', loadFeed);
  elements.status.append(' ', retry);
}

async function loadFeed() {
  elements.status.replaceChildren('Загрузка ленты…');
  elements.reset.disabled = true;
  state.articles = [];
  state.selected.clear();
  elements.filters.replaceChildren();
  elements.list.replaceChildren();

  try {
    const response = await fetch(FEED_URL, { cache: 'no-cache' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    state.articles = parseFeed(await response.text());
  } catch (error) {
    showError(error);
    return;
  }

  renderFilters(Array.from(new Set(state.articles.flatMap((article) => article.categories))));
  updateView();
}

elements.reset.addEventListener('click', resetFilters);
elements.dialogClose.addEventListener('click', closeDialog);
elements.dialog.addEventListener('close', restoreAfterDialog);

loadFeed();
