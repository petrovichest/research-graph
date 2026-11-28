import { graphMarkup } from './layout.js';
import { escape, amount, compactAmount, percent, winPercent, tone, resultMarkup } from './results.js';

const get = id => document.getElementById(id);
const studies = get('studies');
const plot = document.querySelector('.plot');
const drawing = document.querySelector('.drawing');
const canvasTitle = document.querySelector('.canvas-title');
const message = get('graph-message');
const nodeLayer = get('nodes');
const edgeLayer = get('edges');
const summary = get('summary');
const composition = get('composition');
const results = get('results');
const disclosure = get('disclosure');
const approve = get('approve');
const newStudy = get('new-study');
const newNode = get('new-node');
const studyForm = get('study-form');
const nodeForm = get('node-form');
const feedback = get('feedback');
const rows = get('link-rows');
const statuses = { draft: 'Черновик', approved: 'Допущена к проверке', checked: 'Проверена' };
const graphStatuses = { ...statuses, checked: 'Нет % от оборота' };
const arrow = '<svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true"><path d="M2 7h9m-3-3 3 3-3 3" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>';

let studyId = '';
let byId = new Map();
let incoming = new Map();
let outgoing = new Map();
let order = [];
let selected = '';
let activeForm = null;
let loading = false;
let writing = false;
let graphReady = false;
let graphRequest;
let detailsRequest;
let activeDetails;
const studyPath = id => '/studies/' + encodeURIComponent(id);
const nodePath = (study, id) => studyPath(study) + '/nodes/' + encodeURIComponent(id);

async function request(path, { signal, body, post = false } = {}) {
  const response = await fetch('/api/v1' + path, {
    method: post ? 'POST' : 'GET',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    const detail = payload?.detail;
    if (typeof detail === 'string' && detail) throw new Error(detail);
    if (response.status === 403) throw new Error('Для этого действия нужен доступ владельца.');
    if (response.status === 422) throw new Error('API отклонил значения полей.');
    throw new Error(`Запрос завершился с ошибкой (${response.status}).`);
  }
  return response.json();
}

function showFeedback(text = '', error = false) {
  feedback.classList.toggle('error', error);
  feedback.textContent = text;
}

function showMessage(text, retry) {
  message.replaceChildren(document.createTextNode(text));
  message.hidden = !text;
  if (retry) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'Повторить';
    button.addEventListener('click', retry);
    message.append(button);
  }
}

function updateControls() {
  const blocked = writing || Boolean(activeForm);
  studies.disabled = blocked || studies.options.length < 2;
  newStudy.disabled = blocked || loading;
  newNode.disabled = blocked || loading || !graphReady;
  approve.disabled = writing;
  if (activeForm) {
    for (const field of activeForm.elements) field.disabled = writing;
    get('incoming').hidden = byId.size === 0;
  }
}

function setStudies(items, id) {
  studies.replaceChildren(new Option('Выбрать исследование', ''));
  for (const item of items) studies.add(new Option(item.title, String(item.id)));
  studies.value = id;
}

function setExpanded(expanded) {
  disclosure.setAttribute('aria-expanded', String(expanded));
  disclosure.firstElementChild.textContent = expanded ? 'Свернуть результаты' : 'Открыть результаты';
  composition.hidden = expanded;
  results.hidden = !expanded;
}

function showSummary(node, detail) {
  const { title, rule, status, mean_return_pct: value, net_profit: net, trade_count: trades, win_rate_pct: wins } = node;
  const type = incoming.get(node.id).some(link => link.kind === 'member') ? 'Составная' : 'Простая';
  const stats = [
    net == null ? '' : `<strong>${compactAmount(net)}${detail?.unit ? ' ' + escape(detail.unit) : ''}</strong> чистыми`,
    trades == null ? '' : `Сделок ${amount(trades)}`,
    wins == null ? '' : `Винрейт ${winPercent(wins)}`
  ].filter(Boolean);
  const comparable = detail?.checks.filter(check => check.turnover > 0).length;
  const method = status === 'checked'
    ? (value === null ? 'Доходность от оборота недоступна' : comparable ? `Сопоставимых проверок · ${amount(comparable)}` : 'Среднее по сопоставимым проверкам')
    : statuses[status];
  const previousToggle = summary.querySelector('#rule-toggle');
  const ruleExpanded = previousToggle?.getAttribute('aria-expanded') === 'true';
  const restoreRuleFocus = previousToggle && document.activeElement === previousToggle;
  summary.innerHTML = `<div class="panel-label"><span>Выбранная гипотеза</span><span>${type}</span></div>
    <h2>${escape(title)}</h2>
    <div class="metric"><div class="small secondary">Чистый результат · % от оборота</div>
    <strong class="result number ${tone(value)}">${value === null ? (status === 'checked' ? '—' : 'Без проверки') : percent(value)}</strong>
    <p class="small secondary">${method}</p>
    ${stats.length ? `<p class="quick-stats number">${stats.join(' · ')}</p>` : ''}</div>
    <p id="rule-text" class="description secondary${ruleExpanded ? '' : ' clamped'}">${escape(rule)}</p>
    <button id="rule-toggle" class="small" type="button" aria-controls="rule-text" aria-expanded="${ruleExpanded}" hidden>
      ${ruleExpanded ? 'Свернуть правило' : 'Показать полное правило'}
    </button>`;
  updateRuleToggle();
  if (restoreRuleFocus) get('rule-toggle').focus();
}

function updateRuleToggle() {
  const rule = get('rule-text');
  if (!rule) return;
  const toggle = get('rule-toggle');
  toggle.hidden = rule.classList.contains('clamped') && rule.scrollHeight <= rule.clientHeight;
}

summary.addEventListener('click', event => {
  if (event.target.id !== 'rule-toggle') return;
  const toggle = event.target;
  const expanded = get('rule-text').classList.toggle('clamped') === false;
  toggle.setAttribute('aria-expanded', String(expanded));
  toggle.textContent = expanded ? 'Свернуть правило' : 'Показать полное правило';
});
new ResizeObserver(updateRuleToggle).observe(summary);


function relationList(title, ids, withCounts = false) {
  if (!ids.length) return '';
  return `<section class="relation-group"><h3>${title}</h3><ul class="members">
    ${ids.map(id => `<li><button type="button" class="member-link" data-id="${escape(id)}">
      ${escape(byId.get(id).title)}${withCounts ? `<span class="count secondary number">${amount(byId.get(id).inclusions)}</span>` : ''}${arrow}
    </button></li>`).join('')}</ul></section>`;
}

function repeatedMembers(id) {
  // Propagate the number of paths backwards through membership edges only.
  const paths = new Map([[id, 1]]);
  const repeated = [];
  for (let index = order.length - 1; index >= 0; index--) {
    const current = order[index];
    if (!paths.has(current)) continue;
    const count = paths.get(current);
    const members = incoming.get(current).filter(link => link.kind === 'member');
    for (const { from_id } of members) paths.set(from_id, (paths.get(from_id) ?? 0) + count);
    if (!members.length && count > 1) repeated.push([current, count]);
  }
  return repeated.reverse();
}

function showComposition(node) {
  const from = kind => incoming.get(node.id).filter(link => link.kind === kind).map(link => link.from_id);
  const to = kind => outgoing.get(node.id).filter(link => link.kind === kind).map(link => link.to_id);
  const members = from('member');
  composition.innerHTML = relationList('Входит в эту гипотезу', members, true) +
    (members.length ? `<p class="composition-note small"><strong>${members.length > 1 ? members.map(id => amount(byId.get(id).inclusions)).join(' + ') + ' = ' : ''}${amount(node.inclusions)}</strong> включений.</p>
      ${repeatedMembers(node.id).map(([id, count]) => `<p class="small secondary">${escape(byId.get(id).title)} · включений: ${amount(count)}.</p>`).join('')}` : '') +
    relationList('Развитие идеи', to('idea')) +
    relationList('Входит в состав', to('member')) +
    relationList('Развивает идею', from('idea'));
  if (!composition.firstElementChild) {
    composition.innerHTML = '<p class="composition-empty">Связей с другими гипотезами нет.</p>';
  }
}

function select(id) {
  detailsRequest?.abort();
  activeDetails = undefined;
  selected = id;
  const node = byId.get(id);
  for (const element of nodeLayer.children) element.setAttribute('aria-pressed', String(element.dataset.id === id));
  for (const element of edgeLayer.children) {
    const related = element.dataset.from === id || element.dataset.to === id;
    element.classList.toggle('related', related);
    element.classList.toggle('unrelated', !related);
  }
  setExpanded(false);
  disclosure.hidden = node?.status !== 'checked';
  approve.hidden = node?.status !== 'draft';
  results.replaceChildren();
  if (node) {
    summary.replaceChildren();
    showSummary(node);
    showComposition(node);
  } else {
    summary.replaceChildren();
    composition.replaceChildren();
  }
}

function renderGraph(graph, preferred) {
  const { nodes, links } = graph;
  const normalizedNodes = nodes.map(node => ({ ...node, id: String(node.id), apiId: node.id }));
  const normalizedLinks = links.map(link => ({ ...link, from_id: String(link.from_id), to_id: String(link.to_id) }));
  const layout = graphMarkup(normalizedNodes, normalizedLinks.map(link => [link.from_id, link.to_id, link.kind]),
    escape, percent, tone, graphStatuses);
  byId = new Map(normalizedNodes.map(node => [node.id, node]));
  incoming = new Map(normalizedNodes.map(node => [node.id, []]));
  outgoing = new Map(normalizedNodes.map(node => [node.id, []]));
  for (const link of normalizedLinks) {
    incoming.get(link.to_id).push(link);
    outgoing.get(link.from_id).push(link);
  }
  order = layout.order;
  canvasTitle.textContent = graph.study.title;
  edgeLayer.innerHTML = layout.edges;
  nodeLayer.innerHTML = layout.points;
  drawing.setAttribute('width', layout.width);
  drawing.setAttribute('height', layout.height);
  drawing.setAttribute('viewBox', `0 0 ${layout.width} ${layout.height}`);
  drawing.toggleAttribute('hidden', !nodes.length);
  const mostInclusive = normalizedNodes.reduce((best, node) => (
    !best || node.inclusions > best.inclusions ? node : best
  ), null);
  select(byId.has(preferred) ? preferred : mostInclusive?.id ?? '');
  showMessage(nodes.length ? '' : 'В исследовании пока нет гипотез. Добавьте первый черновик.');
}

async function loadStudy(id, preferred, resetScroll = true) {
  graphRequest?.abort();
  const controller = graphRequest = new AbortController();
  studyId = id;
  studies.value = id;
  graphReady = false;
  loading = Boolean(id);
  select('');
  drawing.setAttribute('hidden', '');
  canvasTitle.textContent = id ? studies.selectedOptions[0].textContent : 'Граф исследований';
  if (resetScroll) plot.scrollTo(0, 0);
  showMessage(id ? 'Загружаем граф…' : 'Выберите или создайте исследование.');
  updateControls();
  if (!id) return false;
  try {
    const graph = await request(studyPath(id) + '/graph', { signal: controller.signal });
    if (controller.signal.aborted) return false;
    renderGraph(graph, preferred);
    graphReady = true;
    if (!resetScroll && preferred) revealNode(preferred, false);
    return true;
  } catch (error) {
    if (!controller.signal.aborted) showMessage('Не удалось загрузить граф. ' + error.message, () => loadStudy(id, preferred));
    return false;
  } finally {
    if (controller === graphRequest) {
      loading = false;
      updateControls();
    }
  }
}

async function loadStudies() {
  loading = true;
  updateControls();
  showMessage('Загружаем исследования…');
  try {
    const list = (await request('/studies')).studies;
    setStudies(list, list.length ? String(list[0].id) : '');
    await loadStudy(studies.value);
  } catch (error) {
    showMessage('Не удалось загрузить исследования. ' + error.message, loadStudies);
    loading = false;
    updateControls();
  }
}

async function loadDetails() {
  if (activeDetails !== undefined) {
    results.innerHTML = resultMarkup(activeDetails);
    return;
  }
  detailsRequest?.abort();
  const controller = detailsRequest = new AbortController();
  results.textContent = 'Загружаем результаты…';
  try {
    const payload = await request(nodePath(studyId, selected), { signal: controller.signal });
    if (controller.signal.aborted) return;
    activeDetails = payload.results;
    showSummary({ ...payload.node, id: selected }, activeDetails);
    results.innerHTML = resultMarkup(activeDetails);
  } catch (error) {
    if (controller.signal.aborted) return;
    const button = document.createElement('button');
    button.textContent = 'Повторить';
    button.addEventListener('click', loadDetails);
    results.replaceChildren(document.createTextNode('Не удалось загрузить результаты. ' + error.message + ' '), button);
  }
}

function revealNode(id, focus = true) {
  const point = [...nodeLayer.children].find(element => element.dataset.id === id);
  if (!point) return;
  if (focus) point.focus({ preventScroll: true });
  point.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function restoreCard() {
  if (activeForm) activeForm.hidden = true;
  activeForm = null;
  get('node-card').hidden = false;
  updateControls();
}

function openForm(form) {
  form.reset();
  rows.replaceChildren();
  activeForm = form;
  get('node-card').hidden = true;
  form.hidden = false;
  showFeedback();
  updateControls();
  form.elements.title.focus();
}

function addLinkRow() {
  const row = document.createElement('div');
  row.className = 'link-row';
  row.innerHTML = `<label>Исходная гипотеза<select name="from_id" required></select></label>
    <label>Тип связи<select name="kind">
      <option value="idea">Развивает идею</option><option value="member">Включает в состав</option>
    </select></label><button type="button">Удалить связь</button>`;
  const source = row.querySelector('select');
  source.add(new Option('Выберите гипотезу', ''));
  for (const node of byId.values()) source.add(new Option(node.title, node.id));
  if (selected) source.value = selected;
  row.querySelector('button').addEventListener('click', () => {
    row.remove();
    get('add-link').focus();
  });
  rows.append(row);
  source.focus();
}

function formText(form, name) {
  const field = form.elements[name];
  const value = field.value.trim();
  if (!value) {
    field.setCustomValidity('Заполните поле.');
    field.reportValidity();
    field.setCustomValidity('');
  }
  return value;
}

async function write(action) {
  if (writing) return;
  writing = true;
  updateControls();
  showFeedback('Сохраняем…');
  try {
    await action();
  } catch (error) {
    showFeedback('Не удалось сохранить. ' + error.message, true);
  } finally {
    writing = false;
    updateControls();
  }
}

studyForm.addEventListener('submit', async event => {
  event.preventDefault();
  const title = formText(studyForm, 'title');
  if (!title) return;
  await write(async () => {
    const study = await request('/studies', { post: true, body: { title } });
    const id = String(study.id);
    studies.add(new Option(study.title, id));
    restoreCard();
    await loadStudy(id);
    showFeedback('Исследование создано.');
  });
  if (!activeForm) (graphReady ? newNode : message.querySelector('button'))?.focus();
});

nodeForm.addEventListener('submit', event => {
  event.preventDefault();
  const title = formText(nodeForm, 'title');
  const rule = title && formText(nodeForm, 'rule');
  if (!rule) return;
  const links = [...rows.children].map(row => ({
    from_id: byId.get(row.querySelector('[name="from_id"]').value).apiId,
    kind: row.querySelector('[name="kind"]').value
  }));
  void write(async () => {
    const { node, created } = await request(studyPath(studyId) + '/nodes', { post: true, body: { title, rule, links } });
    const id = String(node.id);
    restoreCard();
    const loaded = await loadStudy(studyId, id, false);
    showFeedback(created ? 'Черновик создан.' : 'Открыта существующая гипотеза с таким правилом и составом.');
    if (loaded) revealNode(id);
  });
});

approve.addEventListener('click', () => {
  const id = selected;
  void write(async () => {
    const { node } = await request(nodePath(studyId, id) + '/approve', { post: true });
    if (node.status !== 'approved') {
      await loadStudy(studyId, id, false);
      showFeedback('Статус гипотезы уже изменился.');
      revealNode(id);
      return;
    }
    const point = [...nodeLayer.children].find(element => element.dataset.id === id);
    const scoreText = graphStatuses[node.status];
    point.querySelector('.score').textContent = scoreText;
    const count = node.inclusions > 1 ? ', включений: ' + node.inclusions : '';
    point.setAttribute('aria-label', `${node.title}, ${scoreText}${count}`);
    byId.set(id, { ...node, id, apiId: node.id });
    select(id);
    showFeedback('Гипотеза допущена к проверке.');
    revealNode(id);
  });
});

function chooseNode(id, reveal = false) {
  if (activeForm || writing) return;
  showFeedback();
  select(id);
  if (reveal) revealNode(id);
}

nodeLayer.addEventListener('click', event => {
  const point = event.target.closest('.node');
  if (point) chooseNode(point.dataset.id);
});
nodeLayer.addEventListener('keydown', event => {
  const point = event.target.closest('.node');
  if (point && (event.key === 'Enter' || event.key === ' ')) {
    event.preventDefault();
    chooseNode(point.dataset.id);
  }
});
composition.addEventListener('click', event => {
  const button = event.target.closest('button');
  if (button) chooseNode(button.dataset.id, true);
});
disclosure.addEventListener('click', () => {
  const expanded = disclosure.getAttribute('aria-expanded') === 'false';
  setExpanded(expanded);
  if (expanded) void loadDetails();
  else detailsRequest?.abort();
});
studies.addEventListener('change', () => {
  showFeedback();
  void loadStudy(studies.value);
});
newStudy.addEventListener('click', () => openForm(studyForm));
newNode.addEventListener('click', () => openForm(nodeForm));
get('add-link').addEventListener('click', addLinkRow);
for (const [form, trigger] of [[studyForm, newStudy], [nodeForm, newNode]]) {
  form.querySelector('[data-cancel]').addEventListener('click', () => {
    showFeedback();
    restoreCard();
    trigger.focus();
  });
}

new ResizeObserver(() => plot.style.setProperty('--canvas-width', plot.clientWidth + 'px')).observe(plot);
void loadStudies();
