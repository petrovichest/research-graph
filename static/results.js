export const escape = value => String(value).replace(/[&<>"']/g, character => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
})[character]);

const decimal = new Intl.NumberFormat('ru', { maximumFractionDigits: 8 });
const compactDecimal = new Intl.NumberFormat('ru', { maximumFractionDigits: 3 });
const rate = new Intl.NumberFormat('ru', { minimumFractionDigits: 1, maximumFractionDigits: 2 });
export const amount = value => value == null ? '—' : decimal.format(value);
export function compactAmount(value) {
  if (value === null) return '—';
  const formatted = compactDecimal.format(value);
  return value === Number(value.toFixed(3)) ? formatted :
    `<span title="${value}">${formatted}</span>`;
}
export const percent = value => value == null ? '—' :
  (value > 0 ? '+' : value < 0 ? '−' : '') + rate.format(Math.abs(value)) + '%';
export const winPercent = value => value == null ? '—' : rate.format(value) + '%';
export const tone = value => value > 0 ? 'positive' : value < 0 ? 'negative' : '';

const checkRate = check => check.turnover > 0 ? 100 * check.net_profit / check.turnover : null;

function table(labels, rows, caption) {
  return `<table class="number" aria-label="${caption}">
    <thead><tr>${labels.map(label => `<th scope="col">${label}</th>`).join('')}</tr></thead>
    <tbody>${rows.map(row => `<tr>${row.map(cell => `<td>${cell}</td>`).join('')}</tr>`).join('')}</tbody>
  </table>`;
}

export function resultMarkup(result) {
  if (!result) return '<p class="small secondary">У этой гипотезы пока нет результатов.</p>';
  const { checks, conditions, unit, report, trades } = result;
  const sum = key => checks.reduce((total, check) => total + check[key], 0);
  const count = sum('trade_count');
  const unknownTurnover = checks.some(check => check.turnover === null);
  const turnover = unknownTurnover ? null : sum('turnover');
  const unavailableRate = unknownTurnover
    ? 'Итог в процентах недоступен без известного положительного оборота.'
    : 'Итог в процентах недоступен при нулевом обороте.';
  const totals = [
    ['Чистая прибыль', compactAmount(sum('net_profit'))], ['Оборот', compactAmount(turnover)],
    ['Сделок', amount(count)], ['Винрейт', winPercent(count ? 100 * sum('winning_trades') / count : null)],
    ['Комиссии', compactAmount(sum('fees'))]
  ];
  const comparable = checks.filter(check => checkRate(check) !== null).length;
  const checkRows = checks.map(check => [
    escape(check.label), amount(check.turnover), amount(check.net_profit), percent(checkRate(check))
  ]);
  const period = [conditions.start_utc, conditions.end_utc].map(date => date || '—').join(' — ');
  const tradeRows = trades?.map(trade => {
    const meta = [trade.instrument, trade.entry_utc, trade.exit_utc].filter(Boolean);
    return [
      escape(trade.label) + meta.map(value => `<span class="trade-meta secondary">${escape(value)}</span>`).join(''),
      amount(trade.turnover), amount(trade.net_profit), amount(trade.fees)
    ];
  });
  return `<h3>Общие итоги${unit ? ` <span class="secondary">· ${escape(unit)}</span>` : ''}</h3>
    <dl class="totals number">${totals.map(([label, value]) => `<div><dt>${label}</dt><dd>${value}</dd></div>`).join('')}</dl>
    ${checks.length ? `<div class="panel-section"><h3>Разбивка по проверкам</h3>
      ${table(['Сценарий', 'Оборот', 'Чистыми', 'Итог, %'], checkRows, 'Результаты проверок')}
      <p class="secondary result-method">${comparable ? `Среднее по проверкам с положительным оборотом · ${amount(comparable)} из ${amount(checks.length)}` : unavailableRate}</p>
    </div>` : ''}
    <div class="panel-section"><h3>Условия</h3>
      <dl class="tests number">
        <dt>Период (UTC)</dt><dd>${escape(period)}</dd>
        <dt>Исполнение</dt><dd>${escape(conditions.execution)}</dd>
        <dt>Издержки</dt><dd>${escape(conditions.costs)}</dd>
        ${conditions.notes ? `<dt>Примечание</dt><dd>${escape(conditions.notes)}</dd>` : ''}
      </dl>
    </div>
    ${tradeRows?.length ? `<div class="panel-section"><h3>Журнал сделок</h3>
      ${table(['Сделка', 'Оборот', 'Чистыми', 'Комиссия'], tradeRows, 'Журнал сделок')}
    </div>` : ''}
    ${report ? `<details class="panel-section"><summary>Отчёт</summary><p class="report-text">${escape(report)}</p></details>` : ''}`;
}
