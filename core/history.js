// core/history.js — search and month or year groups for Time Card History,
// Reimbursable Expenses and Invoice History. Display only: it never changes
// or saves a record. The three render functions (core/ui.js,
// core/invoicing.js) hand their items and a row builder to renderHistory().

const HISTORY_SEARCH_FROM = 6; // shorter lists get no search box

// What's typed and which groups were opened or closed by hand. In memory
// only, and cleared when another project is shown.
const historyViews = {};

const HISTORY_KINDS = {
  logs: {
    placeholder: "Search dates and notes",
    one: "{n} entry",
    many: "{n} entries",
    day: (log) => {
      const d = new Date(log.startTimeISO || log.date);
      return isNaN(d.getTime()) ? null : localDateInputValue(d);
    },
    text: (log) => [log.date, log.notes, displayNote(log.notes)],
    totals: (items) => {
      const hours = items.reduce((sum, l) => sum + logHours(l), 0);
      return [tx("{n} hrs", { n: hours.toFixed(2) }), formatMoney(items.reduce((sum, l) => sum + logPay(l), 0))];
    },
  },
  expenses: {
    placeholder: "Search titles, categories, dates",
    one: "{n} expense",
    many: "{n} expenses",
    day: (e) => expenseDayKey(e.date),
    text: (e) => [e.date, e.title, e.category, tx(e.category), formatMoney(e.amount)],
    totals: (items) => [formatMoney(items.reduce((sum, e) => sum + (Number(e.amount) || 0), 0))],
  },
  invoices: {
    placeholder: "Search #number, client, status",
    one: "{n} invoice",
    many: "{n} invoices",
    byYear: true, // about one a month: months would be mostly headings
    keepOpen: (inv) => !inv.paid,
    day: (inv) => expenseDayKey(inv.dateIssued),
    text: (inv) => [
      `#${inv.invoiceNumber}`,
      inv.dateIssued,
      inv.clientDetails,
      formatMoney(inv.total),
      ...(inv.paid ? ["Paid"] : isInvoiceOverdue(inv) ? ["Overdue", "Outstanding"] : ["Outstanding"]).flatMap((s) => [s, tx(s)]),
      ...(inv.lineItems || []).map((li) => li.description),
    ],
    totals: (items) => {
      const sum = (list) => list.reduce((total, i) => total + (Number(i.total) || 0), 0);
      const unpaid = sum(items.filter((i) => !i.paid));
      return [formatMoney(sum(items)), ...(unpaid ? [tx("{money} unpaid", { money: formatMoney(unpaid) })] : [])];
    },
  },
};

// Case and accents don't matter, nor do Arabic vowel marks and hamzas.
function searchText(value) {
  return String(value ?? "").normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
}

// A period is "YYYY-MM", "YYYY" for invoices, "" for undated records.
function historyPeriodLabel(period, locale = isAppRtl() ? appLocale() : "en-US") {
  if (!period) return tx("No date");
  const [y, m] = period.split("-").map(Number);
  if (!m) return String(y);
  return new Date(y, m - 1, 1).toLocaleDateString(locale, { month: "long", year: "numeric" });
}

function historyPeriod(kind, day) {
  return day.slice(0, HISTORY_KINDS[kind].byYear ? 4 : 7);
}

/**
 * The matching items in month or year groups, newest first; items of one day keep
 * their order. Every typed word has to appear somewhere in the item.
 * @returns {{period: string, items: object[]}[]}
 */
function groupHistory(kind, items, query = "") {
  const cfg = HISTORY_KINDS[kind];
  const words = searchText(query).split(/\s+/).filter(Boolean);
  const dated = items.map((item) => ({ item, day: cfg.day(item) || "" }));
  const found = dated.filter(({ item, day }) => {
    if (!words.length) return true;
    const text = searchText(
      [day, ...(day ? [historyPeriodLabel(day.slice(0, 7)), historyPeriodLabel(day.slice(0, 7), "en-US")] : []), ...cfg.text(item)].join("\n"),
    );
    return words.every((w) => text.includes(w));
  });
  found.sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : 0));

  const groups = [];
  found.forEach(({ item, day }) => {
    const period = historyPeriod(kind, day);
    const last = groups[groups.length - 1];
    if (last && last.period === period) last.items.push(item);
    else groups.push({ period, items: [item] });
  });
  return groups;
}

function historyView(kind) {
  const view = historyViews[kind];
  if (view && view.projectId === activeProjectId) return view;
  return (historyViews[kind] = { projectId: activeProjectId, query: "", open: {} });
}

function historySummary(kind, items) {
  const { one, many, totals } = HISTORY_KINDS[kind];
  return [txCount(items.length, one, many), ...totals(items)].join(" · ");
}

// A search shows everything it finds. Otherwise the choice made by hand
// counts, and until there is one: the newest group is open, and so are all of
// a short list and any group with an unpaid invoice.
function isHistoryPeriodOpen(kind, group, index, count) {
  const view = historyView(kind);
  if (view.query.trim()) return true;
  const { keepOpen } = HISTORY_KINDS[kind];
  return (
    view.open[group.period] ??
    (index === 0 || count < HISTORY_SEARCH_FROM || Boolean(keepOpen && group.items.some(keepOpen)))
  );
}

function renderHistory(kind, tbody, items, buildRow) {
  const view = historyView(kind);
  renderHistorySearch(kind, tbody, items.length);
  const groups = groupHistory(kind, items, view.query);
  const searching = Boolean(view.query.trim());

  const status = document.getElementById(`${kind}SearchStatus`);
  if (status) {
    const found = groups.flatMap((g) => g.items);
    status.textContent = !searching ? "" : found.length ? tx("Found {summary}", { summary: historySummary(kind, found) }) : tx("Nothing found.");
  }

  // Rebuilding the rows drops the focus: put it back on the same heading.
  const focusedId = tbody.contains(document.activeElement) ? document.activeElement.id : "";
  tbody.innerHTML = "";
  tbody.dataset.count = items.length; // the desktop header's badge
  groups.forEach((group, index) => {
    const { period, items: rows } = group;
    const open = isHistoryPeriodOpen(kind, group, index, items.length);
    const label = `
      <span class="font-semibold text-slate-700">${historyPeriodLabel(period)}</span>
      <span class="text-xs font-medium text-slate-500">${historySummary(kind, rows)}</span>`;
    const layout = "w-full min-h-[44px] px-4 sm:px-6 py-2 flex flex-wrap items-center gap-x-3 text-start";
    const tr = document.createElement("tr");
    tr.className = "history-period bg-slate-50";
    tr.innerHTML = `<th colspan="7" class="p-0 font-normal">${
      searching
        ? `<div class="${layout}">${label}</div>`
        : `<button type="button" id="${kind}Period-${period}" aria-expanded="${open}" onclick="toggleHistoryPeriod('${kind}', '${period}', ${!open})"
            class="${layout} hover:bg-slate-100 transition focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary">
            <i class="fa-solid fa-chevron-${open ? "down" : "right"} w-3 text-xs text-slate-500" aria-hidden="true"></i>${label}
          </button>`
    }</th>`;
    tbody.appendChild(tr);
    if (open) rows.forEach((item) => tbody.appendChild(buildRow(item)));
  });
  if (focusedId) document.getElementById(focusedId)?.focus();
}

const HISTORY_RENDERERS = {
  logs: () => renderLogsTable(),
  expenses: () => renderExpensesTable(),
  invoices: () => renderInvoiceHistory(),
};

function toggleHistoryPeriod(kind, period, open) {
  historyView(kind).open[period] = open;
  HISTORY_RENDERERS[kind]();
}

// A record just saved by hand must be on screen, whatever group it's in.
function showInHistory(kind, item) {
  const view = historyView(kind);
  view.query = "";
  view.open[historyPeriod(kind, HISTORY_KINDS[kind].day(item) || "")] = true;
}

// The search box is created above the table on first use, so neither shell
// needs markup for it. It stays outside the rows, so typing isn't
// interrupted when they're rebuilt.
function renderHistorySearch(kind, tbody, count) {
  const view = historyView(kind);
  let box = document.getElementById(`${kind}SearchBox`);
  if (!box) {
    const table = tbody.closest && tbody.closest(".overflow-x-auto");
    if (!table) return;
    table.insertAdjacentHTML(
      "beforebegin",
      `<div id="${kind}SearchBox" class="px-4 sm:px-6 py-3 border-b border-slate-100">
        <input type="search" id="${kind}Search" placeholder="${HISTORY_KINDS[kind].placeholder}" aria-label="${HISTORY_KINDS[kind].placeholder}" autocomplete="off"
          class="block w-full min-h-[44px] sm:min-h-0 rounded-xl border border-slate-300 px-3 py-2 text-base sm:text-sm focus:ring-2 focus:ring-primary focus:outline-none" />
        <p id="${kind}SearchStatus" role="status" class="text-xs text-slate-500 mt-1.5 empty:hidden"></p>
      </div>`,
    );
    box = document.getElementById(`${kind}SearchBox`);
    translateMarkup(box);
    document.getElementById(`${kind}Search`).addEventListener("input", (e) => {
      historyView(kind).query = e.target.value;
      HISTORY_RENDERERS[kind]();
    });
  }
  const input = document.getElementById(`${kind}Search`);
  if (input.value !== view.query) input.value = view.query;
  box.classList.toggle("hidden", count < HISTORY_SEARCH_FROM && !view.query);
}
