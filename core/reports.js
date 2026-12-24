// core/reports.js — the Reports view: hours, earnings, expenses and invoices
// per month for one year, across all projects or one, what is still owed,
// and the Excel export. Read-only: it never changes, stamps or saves a
// record. Renders into #reportsRoot, which each shell places itself (a panel
// on desktop, a tab on the phone).

const REPORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function reportMonthName(index) {
  return tx(REPORT_MONTHS[index]);
}

// What the view shows. In memory only: it opens on this year, all projects.
let reportView = { year: null, projectId: "", metric: "earnings" };

function logHours(log) {
  return (Number(log.netDurationMs) || 0) / (1000 * 60 * 60);
}

// A shift is priced at its own stored rate, like Work Earnings in
// renderStats(). Never re-priced from the project's current rate unless it
// has none. In whole cents, so shifts, invoice rows and totals always add up.
function logPay(log) {
  return roundCents(logHours(log) * (Number(log.hourlyRate) || getProjectRate(log.projectId)));
}

// { year, month (0-11) } in local time, or null for an unreadable date.
function logYearMonth(log) {
  const d = new Date(log.startTimeISO || log.date);
  return isNaN(d.getTime()) ? null : { year: d.getFullYear(), month: d.getMonth() };
}

function dayYearMonth(value) {
  const key = expenseDayKey(value);
  return key ? { year: Number(key.slice(0, 4)), month: Number(key.slice(5, 7)) - 1 } : null;
}

// Drafts that were never exported aren't invoices yet (same rule as Invoice
// History).
function isSentInvoice(inv) {
  return !inv.deletedAt && inv.exported !== false;
}

function reportYears() {
  const years = new Set([new Date().getFullYear()]);
  const add = (ym) => ym && years.add(ym.year);
  logs.forEach((l) => add(logYearMonth(l)));
  expenses.forEach((e) => add(dayYearMonth(e.date)));
  invoices.filter(isSentInvoice).forEach((i) => add(dayYearMonth(i.dateIssued)));
  return [...years].sort((a, b) => b - a);
}

/**
 * One year's figures. Shifts count in the month they started, expenses by
 * their date, invoices by their issue date.
 * @param {number} year
 * @param {string} projectId "" for all projects
 */
function computeYearReport(year, projectId) {
  const inScope = (r) => !projectId || r.projectId === projectId;
  const months = REPORT_MONTHS.map(() => ({ hours: 0, earnings: 0, expenses: 0, invoiced: 0, paid: 0 }));
  const at = (ym) => (ym && ym.year === year ? months[ym.month] : null);

  logs.filter(inScope).forEach((l) => {
    const m = at(logYearMonth(l));
    if (!m) return;
    m.hours += logHours(l);
    m.earnings += logPay(l);
  });
  expenses.filter(inScope).forEach((e) => {
    const m = at(dayYearMonth(e.date));
    if (m) m.expenses += Number(e.amount) || 0;
  });
  invoices.filter((i) => inScope(i) && isSentInvoice(i)).forEach((i) => {
    const m = at(dayYearMonth(i.dateIssued));
    if (!m) return;
    m.invoiced += Number(i.total) || 0;
    if (i.paid) m.paid += Number(i.total) || 0;
  });

  const total = { hours: 0, earnings: 0, expenses: 0, invoiced: 0, paid: 0 };
  months.forEach((m) => Object.keys(total).forEach((k) => (total[k] += m[k])));
  return { months, total };
}

/**
 * What clients still owe, for all time, per project with anything open:
 * sent invoices not marked paid, plus shifts and expenses on no sent invoice
 * (the same rule as the Create Invoice list, getInvoiceCoverage()).
 */
function computeOwedByProject() {
  return projects
    .map((p) => {
      const unpaid = invoices.filter((i) => i.projectId === p.id && isSentInvoice(i) && !i.paid);
      const coverage = getInvoiceCoverage(p.id);
      let notInvoiced = 0;
      logs.forEach((l) => {
        if (l.projectId === p.id) notInvoiced += unbilledLogPay(l, coverage);
      });
      expenses.forEach((e) => {
        if (e.projectId === p.id && !coverage.expenses.has(e.id)) notInvoiced += Number(e.amount) || 0;
      });
      return {
        projectId: p.id,
        name: p.name,
        unpaid: unpaid.reduce((sum, i) => sum + (Number(i.total) || 0), 0),
        unpaidCount: unpaid.length,
        overdue: unpaid.filter((i) => isInvoiceOverdue(i)).reduce((sum, i) => sum + (Number(i.total) || 0), 0),
        notInvoiced,
      };
    })
    .filter((r) => r.unpaid >= 0.005 || r.notInvoiced >= 0.005);
}

function formatMoney(n) {
  return isolateInArabic(`$${(Number(n) || 0).toFixed(2)}`);
}

function reportProjectName(projectId) {
  const p = projects.find((x) => x.id === projectId);
  return p ? p.name : tx("Unknown project");
}

function setReportView(change) {
  reportView = { ...reportView, ...change };
  renderReports();
}

// Called by renderUI() after every change and by the shells when the view
// opens; does nothing while it's not on screen.
function renderReports() {
  const root = document.getElementById("reportsRoot");
  if (!root || !root.getClientRects || root.getClientRects().length === 0) return;

  const years = reportYears();
  if (!years.includes(reportView.year)) reportView.year = years[0];
  if (reportView.projectId && !projects.some((p) => p.id === reportView.projectId)) {
    reportView.projectId = "";
  }
  const { year, projectId, metric } = reportView;
  const report = computeYearReport(year, projectId);

  // Re-rendering replaces the selects; put focus back where it was.
  const focusedId = root.contains(document.activeElement) ? document.activeElement.id : "";
  root.innerHTML = [
    reportFiltersHtml(years),
    reportTilesHtml(report.total),
    reportChartHtml(report.months, metric),
    reportOwedHtml(),
    reportMonthsTableHtml(report),
  ].join("");
  if (focusedId) document.getElementById(focusedId)?.focus();
}

function reportFiltersHtml(years) {
  const field =
    "min-h-[44px] sm:min-h-0 px-3 py-2 border border-slate-300 rounded-xl text-base sm:text-sm bg-white focus:ring-2 focus:ring-primary focus:outline-none";
  const option = (value, label, selected) =>
    `<option value="${escapeHtml(String(value))}"${selected ? " selected" : ""}>${escapeHtml(String(label))}</option>`;
  return `
    <div class="flex flex-wrap items-center gap-3">
      <select id="reportYear" aria-label="${tx("Year")}" class="${field}" onchange="setReportView({ year: Number(this.value) })">
        ${years.map((y) => option(y, y, y === reportView.year)).join("")}
      </select>
      <select id="reportProject" aria-label="${tx("Project")}" class="${field} flex-1 min-w-0" onchange="setReportView({ projectId: this.value })">
        ${option("", tx("All projects"), !reportView.projectId)}
        ${projects.map((p) => option(p.id, p.name, p.id === reportView.projectId)).join("")}
      </select>
      <button type="button" onclick="exportReportToExcel()" class="w-full sm:w-auto min-h-[44px] sm:min-h-0 px-4 py-2 bg-primary hover:bg-primary/90 text-white text-sm font-semibold rounded-xl transition flex items-center justify-center gap-2">
        <i class="fa-solid fa-file-excel"></i> ${tx("Export to Excel")}
      </button>
    </div>`;
}

function reportTilesHtml(total) {
  const tile = (label, value, note = "") => `
    <div class="bg-white p-4 rounded-2xl border border-slate-200 shadow-sm">
      <div class="text-xs font-medium text-slate-500">${label}</div>
      <div class="text-xl font-bold text-slate-800 mt-1">${value}</div>
      <div class="text-xs text-slate-500 mt-1">${note}</div>
    </div>`;
  const unpaid = total.invoiced - total.paid;
  return `
    <div class="grid grid-cols-2 sm:grid-cols-4 gap-3">
      ${tile(tx("Hours"), tx("{n} hrs", { n: total.hours.toFixed(2) }))}
      ${tile(tx("Work earnings"), formatMoney(total.earnings))}
      ${tile(tx("Expenses"), formatMoney(total.expenses))}
      ${tile(tx("Invoiced"), formatMoney(total.invoiced), total.invoiced ? (unpaid >= 0.005 ? tx("{money} not paid yet", { money: formatMoney(unpaid) }) : tx("All paid")) : "")}
    </div>`;
}

// One series, so no legend: the heading says what's plotted. Every bar shows
// its value on hover, focus or tap, and the table below lists them all.
function reportChartHtml(months, metric) {
  const isHours = metric === "hours";
  const format = (v) => (isHours ? tx("{n} hrs", { n: v.toFixed(2) }) : formatMoney(v));
  const values = months.map((m) => m[metric]);
  const max = Math.max(...values);
  const peak = values.indexOf(max);
  const toggle = (value, label) => `
    <button type="button" id="reportMetric-${value}" aria-pressed="${metric === value}" onclick="setReportView({ metric: '${value}' })"
      class="min-h-[44px] sm:min-h-0 px-3 py-1.5 text-xs font-semibold rounded-lg transition ${metric === value ? "bg-white text-slate-800 shadow-sm" : "text-slate-500 hover:text-slate-700"}">${label}</button>`;

  const bars = values
    .map((v, i) => {
      const height = max > 0 ? (v / max) * 100 : 0;
      const label = `${reportMonthName(i)}: ${format(v)}`;
      const tipSide = i < 3 ? "start-0" : i > 8 ? "end-0" : "left-1/2 -translate-x-1/2";
      return `
        <div class="group relative flex-1 h-full flex items-end justify-center focus:outline-none" tabindex="0" role="img" aria-label="${label}">
          <div class="w-full max-w-[24px] mx-px rounded-t bg-secondary group-hover:bg-primary group-focus:bg-primary" style="height:${height}%;${v > 0 ? "min-height:2px" : ""}"></div>
          ${i === peak && max > 0 ? `<div class="absolute top-0 -translate-y-full pb-1 ${tipSide} text-xs font-semibold text-slate-600 whitespace-nowrap group-hover:hidden group-focus:hidden">${format(v)}</div>` : ""}
          <div class="hidden group-hover:block group-focus:block absolute top-0 -translate-y-full ${tipSide} z-10 px-2 py-1 rounded-lg bg-slate-900 text-white text-xs font-medium whitespace-nowrap pointer-events-none">${label}</div>
        </div>`;
    })
    .join("");

  return `
    <div class="bg-white p-4 sm:p-6 rounded-2xl border border-slate-200 shadow-sm">
      <div class="flex items-center justify-between gap-3">
        <h3 class="text-base font-bold text-slate-800">${isHours ? tx("Hours per month") : tx("Work earnings per month")}</h3>
        <div class="flex bg-slate-100 rounded-xl p-1 shrink-0">${toggle("earnings", tx("Earnings"))}${toggle("hours", tx("Hours"))}</div>
      </div>
      ${
        max > 0
          ? `<div class="mt-10 h-40 flex border-b border-slate-200">${bars}</div>
             <div class="flex mt-1.5" aria-hidden="true">${REPORT_MONTHS.map((m, i) => `<div class="flex-1 text-center text-xs text-slate-500"><span class="sm:hidden">${isAppRtl() ? i + 1 : m[0]}</span><span class="hidden sm:inline">${reportMonthName(i)}</span></div>`).join("")}</div>`
          : `<p class="py-10 text-center text-sm text-slate-500">${tx(isHours ? "No hours recorded in {year}." : "No earnings recorded in {year}.", { year: reportView.year })}</p>`
      }
    </div>`;
}

function reportOwedHtml() {
  const rows = computeOwedByProject().filter(
    (r) => !reportView.projectId || r.projectId === reportView.projectId,
  );
  const total = rows.reduce((sum, r) => sum + r.unpaid + r.notInvoiced, 0);
  const line = (r) => {
    const parts = [];
    if (r.unpaid >= 0.005) {
      parts.push(tx("{money} on {invoices}", {
          money: formatMoney(r.unpaid),
          invoices: txCount(r.unpaidCount, "{n} unpaid invoice", "{n} unpaid invoices"),
        }));
    }
    if (r.notInvoiced >= 0.005) parts.push(tx("{money} not invoiced yet", { money: formatMoney(r.notInvoiced) }));
    return `
      <li class="py-3 flex items-center justify-between gap-4">
        <div class="min-w-0">
          <div class="text-sm font-medium text-slate-800 truncate" dir="auto">${escapeHtml(r.name)}</div>
          <div class="text-xs text-slate-500">${parts.join(" · ")}</div>
          ${r.overdue >= 0.005 ? `<div class="text-xs font-medium text-rose-700">${tx("{money} overdue", { money: formatMoney(r.overdue) })}</div>` : ""}
        </div>
        <div class="text-sm font-semibold text-slate-800 whitespace-nowrap">${formatMoney(r.unpaid + r.notInvoiced)}</div>
      </li>`;
  };
  return `
    <div class="bg-white p-4 sm:p-6 rounded-2xl border border-slate-200 shadow-sm">
      <div class="flex items-baseline justify-between gap-4">
        <h3 class="text-base font-bold text-slate-800">${tx("Still owed to you")}</h3>
        <div class="text-xl font-bold text-slate-800">${formatMoney(total)}</div>
      </div>
      <p class="text-xs text-slate-500">${tx("From all years, whichever year is selected above.")}</p>
      ${rows.length ? `<ul class="mt-2 divide-y divide-slate-100">${rows.map(line).join("")}</ul>` : `<p class="mt-3 text-sm text-slate-500">${tx("Nothing: everything is invoiced and paid.")}</p>`}
    </div>`;
}

function reportMonthsTableHtml({ months, total }) {
  const num = "py-2 ps-3 text-end whitespace-nowrap";
  const cells = (m) => `
    <td class="${num}">${m.hours.toFixed(2)}</td>
    <td class="${num}">${formatMoney(m.earnings)}</td>
    <td class="${num}">${formatMoney(m.expenses)}</td>
    <td class="${num}">${formatMoney(m.invoiced)}</td>
    <td class="${num}">${formatMoney(m.paid)}</td>`;
  const rows = months
    .map((m, i) => ({ m, i }))
    .filter(({ m }) => m.hours || m.earnings || m.expenses || m.invoiced)
    .reverse();
  if (!rows.length) return "";
  return `
    <div class="bg-white p-4 sm:p-6 rounded-2xl border border-slate-200 shadow-sm">
      <h3 class="text-base font-bold text-slate-800">${tx("Month by month")}</h3>
      <p class="text-xs text-slate-500">${tx("Invoices count in the month they were issued.")}</p>
      <div class="overflow-x-auto mt-2">
        <table class="w-full text-sm text-slate-600 tabular-nums">
          <thead class="text-xs text-slate-500 border-b border-slate-200">
            <tr><th class="py-2 text-start font-semibold">${tx("Month")}</th>${["Hours", "Earnings", "Expenses", "Invoiced", "Paid"].map((h) => `<th class="${num} font-semibold">${tx(h)}</th>`).join("")}</tr>
          </thead>
          <tbody class="divide-y divide-slate-100">
            ${rows.map(({ m, i }) => `<tr><td class="py-2 font-medium text-slate-800">${reportMonthName(i)}</td>${cells(m)}</tr>`).join("")}
          </tbody>
          <tfoot class="border-t border-slate-300 font-semibold text-slate-800"><tr><td class="py-2">${tx("Total")}</td>${cells(total)}</tr></tfoot>
        </table>
      </div>
    </div>`;
}

// The sheets of the export, for the year and project on screen.
function buildReportSheets(year, projectId) {
  const inScope = (r) => !projectId || r.projectId === projectId;
  const inYear = (ym) => ym && ym.year === year;
  const coverageByProject = new Map();
  const invoiceNumberFor = (kind, record) => {
    if (!coverageByProject.has(record.projectId)) {
      coverageByProject.set(record.projectId, getInvoiceCoverage(record.projectId));
    }
    const coverage = coverageByProject.get(record.projectId);
    const partial = kind === "logs" && coverage.partial.get(record.id);
    const inv = partial ? partial.invoice : coverage[kind].get(record.id);
    return inv ? String(inv.invoiceNumber) : "";
  };
  const day = (value) => {
    const key = expenseDayKey(value);
    return key ? new Date(`${key}T00:00:00`) : null;
  };
  const byFirstCell = (a, b) => (a[0] ? a[0].getTime() : 0) - (b[0] ? b[0].getTime() : 0);
  const { months, total } = computeYearReport(year, projectId);
  const monthRow = (label, m) => [label, m.hours, m.earnings, m.expenses, m.invoiced, m.paid];

  return [
    {
      name: tx("Summary"),
      rtl: isAppRtl(),
      columns: [
        { header: tx("Month"), width: 12 },
        { header: tx("Hours"), type: "money", width: 10 },
        { header: tx("Work earnings ($)"), type: "money", width: 18 },
        { header: tx("Expenses ($)"), type: "money", width: 14 },
        { header: tx("Invoiced ($)"), type: "money", width: 14 },
        { header: tx("Paid ($)"), type: "money", width: 12 },
      ],
      rows: [...months.map((m, i) => monthRow(`${reportMonthName(i)} ${year}`, m)), monthRow(tx("Total"), total)],
    },
    {
      name: tx("Shifts"),
      rtl: isAppRtl(),
      columns: [
        { header: tx("Date"), type: "date", width: 12 },
        { header: tx("Project"), width: 24 },
        { header: tx("Start"), type: "time", width: 8 },
        { header: tx("End"), type: "time", width: 8 },
        { header: tx("Break (min)"), width: 12 },
        { header: tx("Hours"), type: "money", width: 8 },
        { header: tx("Rate ($)"), type: "money", width: 10 },
        { header: tx("Pay ($)"), type: "money", width: 10 },
        { header: tx("Invoice #"), width: 10 },
        { header: tx("Notes"), width: 40 },
      ],
      rows: logs
        .filter((l) => inScope(l) && inYear(logYearMonth(l)))
        .map((l) => [
          new Date(l.startTimeISO || l.date),
          reportProjectName(l.projectId),
          l.startTimeISO ? new Date(l.startTimeISO) : null,
          l.endTimeISO ? new Date(l.endTimeISO) : null,
          Math.round((Number(l.breakMs) || 0) / 60000),
          logHours(l),
          Number(l.hourlyRate) || getProjectRate(l.projectId),
          logPay(l),
          invoiceNumberFor("logs", l),
          displayNote(l.notes || ""),
        ])
        .sort(byFirstCell),
    },
    {
      name: tx("Expenses"),
      rtl: isAppRtl(),
      columns: [
        { header: tx("Date"), type: "date", width: 12 },
        { header: tx("Project"), width: 24 },
        { header: tx("Title"), width: 32 },
        { header: tx("Category"), width: 16 },
        { header: tx("Amount ($)"), type: "money", width: 12 },
        { header: tx("Receipt"), width: 24 },
        { header: tx("Invoice #"), width: 10 },
      ],
      rows: expenses
        .filter((e) => inScope(e) && inYear(dayYearMonth(e.date)))
        .map((e) => [
          day(e.date),
          reportProjectName(e.projectId),
          e.title || "",
          tx(e.category || ""),
          Number(e.amount) || 0,
          e.fileName || "",
          invoiceNumberFor("expenses", e),
        ])
        .sort(byFirstCell),
    },
    {
      name: tx("Invoices"),
      rtl: isAppRtl(),
      columns: [
        { header: tx("Issued"), type: "date", width: 12 },
        { header: tx("Due"), type: "date", width: 12 },
        { header: tx("Invoice #"), width: 10 },
        { header: tx("Project"), width: 24 },
        { header: tx("Client"), width: 28 },
        { header: tx("Total ($)"), type: "money", width: 12 },
        { header: tx("Status"), width: 10 },
        { header: tx("Paid on"), type: "date", width: 12 },
      ],
      rows: invoices
        .filter((i) => inScope(i) && isSentInvoice(i) && inYear(dayYearMonth(i.dateIssued)))
        .map((i) => [
          day(i.dateIssued),
          i.dueDate ? day(i.dueDate) : null,
          String(i.invoiceNumber),
          reportProjectName(i.projectId),
          (i.clientDetails || "").split("\n")[0],
          Number(i.total) || 0,
          i.paid ? tx("Paid") : isInvoiceOverdue(i) ? tx("Overdue") : tx("Unpaid"),
          i.paid && i.paidAt ? new Date(i.paidAt) : null,
        ])
        .sort(byFirstCell),
    },
  ];
}

function exportReportToExcel() {
  const { year, projectId } = reportView;
  const blob = new Blob([buildXlsx(buildReportSheets(year, projectId))], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
  const project = projectId ? `_${reportProjectName(projectId).replace(/[\\/:*?"<>|\s]+/g, "-")}` : "";
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `WorkLogPro_Report_${year}${project}.xlsx`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  // Not revoked at once: an iPhone opens the file in a preview first.
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
