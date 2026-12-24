// core/invoicing.js — invoice creation, the editable preview, totals,
// generateInvoiceHTML() (shared verbatim between the on-screen preview and
// the PDF export), and signature handling (upload/remove/render — the
// signature feature has no purpose outside invoicing, even though its
// upload widget lives in the Shift Settings card in the shell markup).
//
// PDF export never calls window.invoiceAPI (or any Electron API) directly —
// it calls window.platformAdapter.exportPDF(), defined by whichever
// platform shell is loaded (platform-electron/shell.html today).

      // Invoicing Logic
      //
      // Flow: openCreateInvoiceModal() -> loadInvoiceRecordsForRange() picks
      // matching shifts/expenses -> handleCreateInvoiceSubmit() builds
      // `invoiceDraft` and opens the editable preview -> every edit in the
      // preview form re-renders both the totals and a read-only iframe whose
      // content comes from generateInvoiceHTML(), the exact same function
      // used to build the PDF, so what's previewed is what gets printed.

      function escapeHtmlForInvoice(val) {
        return escapeHtml(val === null || val === undefined ? "" : String(val));
      }

      // Signature Settings — stored once, reused on every invoice (see
      // signatureImage in the state block / persistState).
      const SIGNATURE_MAX_BYTES = 1024 * 1024;

      // Inline form errors, like a normal website: the field turns red and
      // the message sits right under it, instead of a popup. The message
      // element is created on first use (id "<inputId>Error"), so neither
      // shell's markup needs it. anchor: element to put the message after
      // (default: the input). An empty message clears the error. Unless
      // options.keepOnInput, the error clears as soon as the field changes.
      function setFieldError(input, message, anchor, options = {}) {
        if (!input || !input.id) return;
        const errId = `${input.id}Error`;
        let el = document.getElementById(errId);
        const after = anchor || input;
        if (!el && message && typeof after.insertAdjacentHTML === "function") {
          after.insertAdjacentHTML(
            "afterend",
            `<p id="${errId}" role="alert" class="hidden items-start gap-1.5 mt-1.5 text-xs font-medium text-destructive"></p>`,
          );
          el = document.getElementById(errId);
        }
        const on = !!message;
        if (input.type !== "file") {
          input.classList.toggle("border-destructive", on);
          input.classList.toggle("ring-1", on);
          input.classList.toggle("ring-destructive", on);
          input.classList.toggle("bg-red-50", on);
          input.classList.toggle("border-slate-300", !on);
          input.setAttribute("aria-invalid", on ? "true" : "false");
          if (on) input.setAttribute("aria-describedby", errId);
        }
        if (el) {
          el.classList.toggle("hidden", !on);
          el.classList.toggle("flex", on);
          el.innerHTML = on
            ? `<i class="fa-solid fa-circle-exclamation mt-0.5"></i><span>${escapeHtml(message)}</span>`
            : "";
        }
        if (on && !options.keepOnInput && typeof input.addEventListener === "function") {
          const clear = () => setFieldError(input, "", anchor);
          input.addEventListener("input", clear, { once: true });
          input.addEventListener("change", clear, { once: true });
        }
      }

      function clearFieldError(id) {
        setFieldError(document.getElementById(id), "");
      }

      function handleSignatureUpload(event) {
        const file = event.target.files[0];
        if (!file) return;

        const sigAnchor =
          (event.target.closest && event.target.closest("label")) || event.target;
        if (!["image/png", "image/jpeg"].includes(file.type)) {
          setFieldError(event.target, tx("Use a PNG or JPEG image."), sigAnchor);
          event.target.value = "";
          return;
        }

        if (file.size > SIGNATURE_MAX_BYTES) {
          setFieldError(
            event.target,
            tx("This image is too large (max about 1 MB). Choose a smaller file."),
            sigAnchor,
          );
          event.target.value = "";
          return;
        }
        setFieldError(event.target, "", sigAnchor);

        const reader = new FileReader();
        reader.onload = function (e) {
          signatureImage = e.target.result;
          stampAndSyncSettings();
          persistState();
          renderSignatureSettings();
        };
        reader.readAsDataURL(file);
      }

      function removeSignature() {
        signatureImage = null;
        stampAndSyncSettings();
        persistState();
        renderSignatureSettings();
        document.getElementById("signatureFileInput").value = "";
      }

      function renderSignatureSettings() {
        const preview = document.getElementById("signaturePreview");
        const emptyLabel = document.getElementById("signatureEmptyLabel");
        const removeBtn = document.getElementById("signatureRemoveBtn");
        if (!preview) return;

        if (signatureImage) {
          preview.src = signatureImage;
          preview.classList.remove("hidden");
          emptyLabel.classList.add("hidden");
          removeBtn.classList.remove("hidden");
        } else {
          preview.classList.add("hidden");
          preview.src = "";
          emptyLabel.classList.remove("hidden");
          removeBtn.classList.add("hidden");
        }
      }

      function openCreateInvoiceModal() {
        if (!requireActiveProject()) return;
        const project = getActiveProject();
        document.getElementById("invBusinessName").value = businessName;
        // Pre-fills "Bill To" with the active project's name — the user can
        // still freely retype it, that's just a manual override, not
        // cross-project data mixing.
        document.getElementById("invClientDetails").value = project
          ? project.name
          : "";
        document.getElementById("invNumber").value = getNextLocalInvoiceNumber();
        ["invNumber", "invRangeStart", "invRangeEnd"].forEach(clearFieldError);
        const invNumberInput = document.getElementById("invNumber");
        if (invNumberInput && !invNumberInput.dataset.clashCheck) {
          invNumberInput.dataset.clashCheck = "1";
          invNumberInput.addEventListener("input", () => {
            const clash = findInvoiceUsingNumber(invNumberInput.value, null);
            setFieldError(invNumberInput, clash ? invoiceNumberClashMessage(invNumberInput.value, clash) : "", null, { keepOnInput: true });
          });
        }
        document.getElementById("invDateIssued").value = localDateInputValue(new Date()); // local day, not UTC
        document.getElementById("invRangeStart").value = "";
        document.getElementById("invRangeEnd").value = "";
        document.getElementById("invRecordsPicker").classList.add("hidden");
        document.getElementById("invShiftChecklist").innerHTML = "";
        document.getElementById("invExpenseChecklist").innerHTML = "";

        ensureProductInvoiceCreateUI();
        document.getElementById("invIsProductInvoice").checked = false;
        document.getElementById("productInvoiceOptions").classList.add("hidden");
        document.getElementById("invProductDescription").value = "";
        document.getElementById("invProductAmount").value = "";
        setProductAmountMode("calculated");

        const modal = document.getElementById("createInvoiceModal");
        modal.classList.remove("hidden");
        modal.classList.add("flex");
      }

      // Product Invoice mode — a per-invoice toggle that hides shift-derived
      // line items from the client-facing preview/PDF, replacing them with
      // one editable manual line item. Injects its own markup into the
      // Create Invoice modal on first use rather than living in a platform
      // shell's HTML file: core/ must work identically across every
      // platform shell (Electron, web) without any of them needing a
      // matching markup change.
      function ensureProductInvoiceCreateUI() {
        if (document.getElementById("productInvoiceSection")) return;

        const anchor = document.getElementById("invRecordsPicker");
        if (!anchor) return;

        anchor.insertAdjacentHTML(
          "beforebegin",
          `<div id="productInvoiceSection" class="border-t border-slate-100 pt-4 space-y-3">
            <div class="flex items-center gap-2">
              <input type="checkbox" id="invIsProductInvoice" onchange="handleProductInvoiceToggle(this.checked)" class="rounded border-slate-300 text-indigo-600 focus:ring-indigo-500" />
              <label for="invIsProductInvoice" class="text-xs font-medium text-slate-700">Product Invoice (hide shift details from client)</label>
            </div>
            <div id="productInvoiceOptions" class="hidden space-y-3 ps-6">
              <div>
                <label class="block text-xs font-medium text-slate-700 mb-1">Amount</label>
                <div class="flex gap-2">
                  <button type="button" id="pmCalculatedBtn" onclick="setProductAmountMode('calculated')" class="flex-1 py-1.5 text-xs font-semibold rounded-lg transition bg-indigo-600 text-white">Calculated from tracked hours</button>
                  <button type="button" id="pmManualBtn" onclick="setProductAmountMode('manual')" class="flex-1 py-1.5 text-xs font-semibold rounded-lg transition bg-slate-100 text-slate-600">Manual amount</button>
                </div>
                <input type="hidden" id="invProductAmountMode" value="calculated" />
              </div>
              <div>
                <label class="block text-xs font-medium text-slate-700 mb-1">Line Item Description</label>
                <input type="text" id="invProductDescription" placeholder="Services Rendered" class="w-full px-3 py-2 border border-slate-300 rounded-xl text-sm focus:ring-2 focus:ring-indigo-500 focus:outline-none" />
              </div>
              <div>
                <label class="block text-xs font-medium text-slate-700 mb-1">Amount ($)</label>
                <input type="number" step="0.01" min="0" id="invProductAmount" readonly class="w-full px-3 py-2 border border-slate-300 bg-slate-50 rounded-xl text-sm focus:ring-2 focus:ring-indigo-500 focus:outline-none" />
                <p id="invProductAmountHint" class="text-[11px] text-slate-400 mt-1">Calculated from the checked shifts above. Checked expenses are listed and added separately.</p>
              </div>
            </div>
          </div>`,
        );
        translateMarkup(document.getElementById("productInvoiceSection"));
      }

      function handleProductInvoiceToggle(checked) {
        document
          .getElementById("productInvoiceOptions")
          .classList.toggle("hidden", !checked);

        if (checked) {
          // Only pre-fill if the user hasn't already typed something —
          // avoids clobbering their own edit on an uncheck/recheck cycle.
          const descInput = document.getElementById("invProductDescription");
          if (!descInput.value.trim()) {
            const project = getActiveProject();
            descInput.value =
              (project && project.lastProductInvoiceDescription) || "";
          }
          setProductAmountMode("calculated");
        }
      }

      // Shared by setProductAmountMode() (Create modal) and
      // renderProductInvoicePreviewControls() (Preview modal) — the two
      // button pairs live in different DOM regions with different ids, but
      // the active/inactive styling logic itself is identical.
      function applyProductModeButtonStyles(calcBtn, manualBtn, calculated) {
        calcBtn.classList.toggle("bg-indigo-600", calculated);
        calcBtn.classList.toggle("text-white", calculated);
        calcBtn.classList.toggle("bg-slate-100", !calculated);
        calcBtn.classList.toggle("text-slate-600", !calculated);
        manualBtn.classList.toggle("bg-indigo-600", !calculated);
        manualBtn.classList.toggle("text-white", !calculated);
        manualBtn.classList.toggle("bg-slate-100", calculated);
        manualBtn.classList.toggle("text-slate-600", calculated);
      }

      // Builds the Product Invoice auto-generated line item. Shared by
      // handleCreateInvoiceSubmit() (Create modal) and
      // updateInvoiceProductToggle() (Preview modal, toggling on mid-edit)
      // so the two entry points can never drift apart. rawDescription may be
      // empty (the Preview modal has no separate description input to read
      // at toggle time — the item's description is edited afterward through
      // the normal expense-row editing) — the fallback chain still resolves
      // the same way either way.
      function buildProductInvoiceLineItem(rawDescription, amount) {
        const project = getActiveProject();
        const description =
          (rawDescription || "").trim() ||
          (project && project.lastProductInvoiceDescription) ||
          "Services Rendered";
        return {
          id: generateId(),
          sourceExpenseId: null,
          description,
          amount: Number(amount) || 0,
          isAutoGenerated: true,
        };
      }

      function setProductAmountMode(mode) {
        document.getElementById("invProductAmountMode").value = mode;

        const calcBtn = document.getElementById("pmCalculatedBtn");
        const manualBtn = document.getElementById("pmManualBtn");
        const calculated = mode === "calculated";
        applyProductModeButtonStyles(calcBtn, manualBtn, calculated);

        const amountInput = document.getElementById("invProductAmount");
        const hint = document.getElementById("invProductAmountHint");
        if (calculated) {
          amountInput.readOnly = true;
          amountInput.classList.add("bg-slate-50");
          hint.textContent =
            tx("Calculated from the checked shifts above. Checked expenses are listed and added separately.");
          // Re-syncs to the live total, discarding whatever manual edit was
          // there — switching back to calculated is meant to trust the
          // formula again, not preserve a manual override.
          recomputeProductInvoiceAmount();
        } else {
          // Deliberately do NOT reset the value here — whatever the
          // calculated amount currently was is a better starting point for
          // manual editing than 0.
          amountInput.readOnly = false;
          amountInput.classList.remove("bg-slate-50");
          hint.textContent = tx("Enter the amount for this line. Checked expenses are listed and added separately.");
        }
      }

      // Live-sums the currently checked shift/expense checklist items — the
      // same data handleCreateInvoiceSubmit() reads at submit time — so
      // "Calculated" mode's displayed amount tracks the checklist selection
      // in real time rather than a one-time snapshot. No-op in manual mode.
      function recomputeProductInvoiceAmount() {
        const modeInput = document.getElementById("invProductAmountMode");
        if (!modeInput || modeInput.value !== "calculated") return;

        const checkedShiftIds = Array.from(
          document.querySelectorAll(".inv-shift-check:checked"),
        ).map((el) => Number(el.value));
        const checkedExpenseIds = Array.from(
          document.querySelectorAll(".inv-expense-check:checked"),
        ).map((el) => Number(el.value));

        const coverage = getInvoiceCoverage(activeProjectId);
        const laborTotal = workItemsLaborTotal(
          logs
            .filter((log) => checkedShiftIds.includes(log.id))
            .map((log) => billableLogTime(log, coverage)),
        );

        // Labor only: the checked expenses still appear as their own rows on
        // the invoice and are added to the total there (see
        // computeInvoiceTotals()), so they must not be folded in here too.
        const amountInput = document.getElementById("invProductAmount");
        if (amountInput) {
          amountInput.value = laborTotal.toFixed(2);
        }
      }

      function closeCreateInvoiceModal() {
        const modal = document.getElementById("createInvoiceModal");
        modal.classList.add("hidden");
        modal.classList.remove("flex");
      }

      function loadInvoiceRecordsForRange() {
        const startVal = document.getElementById("invRangeStart").value;
        const endVal = document.getElementById("invRangeEnd").value;
        const startInput = document.getElementById("invRangeStart");
        const endInput = document.getElementById("invRangeEnd");
        // Both date fields share one row, so the message goes under the row.
        const rangeRow = startInput && startInput.parentElement;
        if (!startVal || !endVal) {
          if (!startVal) setFieldError(startInput, tx("Choose a start date."));
          if (!endVal) {
            setFieldError(endInput, tx("Choose an end date."), startVal ? rangeRow : endInput);
          }
          return;
        }
        if (endVal < startVal) {
          setFieldError(endInput, tx("The end date is before the start date."), rangeRow);
          return;
        }
        setFieldError(startInput, "");
        setFieldError(endInput, "", rangeRow);

        const rangeStart = new Date(`${startVal}T00:00:00`).getTime();
        const rangeEnd = new Date(`${endVal}T23:59:59`).getTime();

        // Scoped to the active project — an invoice should never pull in
        // another project's shifts/expenses just because the dates overlap.
        const matchingLogs = logs.filter((log) => {
          if (log.projectId !== activeProjectId) return false;
          const t = new Date(log.startTimeISO || log.date).getTime();
          return !isNaN(t) && t >= rangeStart && t <= rangeEnd;
        });

        // expense.date is a locale-formatted string (no ISO field exists on
        // expense records). invoiceDayKey() (core/ui.js) normalizes
        // "11/21/2026", "21.11.2026" and "2026-11-21"; new Date() alone
        // can't read "21.11.2026", which left such expenses out entirely.
        const matchingExpenses = expenses.filter((exp) => {
          if (exp.projectId !== activeProjectId) return false;
          const key = invoiceDayKey(exp.date);
          const t = /^\d{4}-\d{2}-\d{2}$/.test(key)
            ? new Date(`${key}T12:00:00`).getTime()
            : new Date(exp.date).getTime();
          return !isNaN(t) && t >= rangeStart && t <= rangeEnd;
        });

        // Anything already on an exported invoice (paid or unpaid, not
        // deleted) is billed — it's hidden from the main list so it can't
        // be invoiced twice. It's still reachable, unchecked, under "Show N
        // already invoiced": old invoice lines only recorded a date, so a
        // shift worked after a day was billed mid-day also looks covered.
        // Same matching rules as Total Payout Due — getInvoiceCoverage()
        // in core/ui.js.
        const coverage = getInvoiceCoverage(activeProjectId);
        const invoiceLabel = (inv) =>
          inv && inv.invoiceNumber ? `#${inv.invoiceNumber}` : tx("an earlier invoice");

        const shiftRow = (log, billedBy) => {
          const hrs = (billedBy ? logHours(log) : billableLogTime(log, coverage).hours).toFixed(2);
          // Only the hours an earlier invoice left out are offered.
          const rest = billedBy ? null : coverage.partial.get(log.id);
          const restNote = rest
            ? ` — ${tx("{n} hrs already on invoice {number}", { n: rest.billedHours.toFixed(2), number: escapeHtml(invoiceLabel(rest.invoice)) })}`
            : "";
          return `
                    <label class="flex items-center gap-2 py-1.5 text-xs ${billedBy ? "text-slate-400" : "text-slate-600"}">
                      <input type="checkbox" class="inv-shift-check" value="${log.id}" ${billedBy ? "data-billed" : "checked data-fresh"} onchange="handleInvoicePickRowChange('inv-shift-check')" />
                      <span class="flex-1">${escapeHtml(log.date || "")} — ${tx("{n} hrs", { n: hrs })} — ${escapeHtml(displayNote(log.notes || "Normal Shift"))}${restNote}${billedBy ? ` — ${tx("on invoice {number}", { number: escapeHtml(invoiceLabel(billedBy)) })}` : ""}</span>
                    </label>`;
        };
        const expenseRow = (exp, billedBy) => `
                    <label class="flex items-center gap-2 py-1.5 text-xs ${billedBy ? "text-slate-400" : "text-slate-600"}">
                      <input type="checkbox" class="inv-expense-check" value="${exp.id}" ${billedBy ? "data-billed" : "checked data-fresh"} onchange="handleInvoicePickRowChange('inv-expense-check')" />
                      <span class="flex-1">${escapeHtml(exp.date || "")} — ${escapeHtml(exp.title)} — $${(Number(exp.amount) || 0).toFixed(2)}${billedBy ? ` — ${tx("on invoice {number}", { number: escapeHtml(invoiceLabel(billedBy)) })}` : ""}</span>
                    </label>`;

        // Each group of 2+ rows (uninvoiced, and "already invoiced") gets
        // its own "Select all". The two never touch each other's rows, so
        // selecting all new shifts can't pull a billed one in by accident;
        // billing them again takes its own deliberate click.
        const selectAllRow = (rowClass, group, count, checked) => `
                    <label class="flex items-center gap-2 py-3 mb-1 border-b border-slate-100 text-xs font-semibold text-slate-700 cursor-pointer select-none">
                      <input type="checkbox" class="inv-select-all" data-target="${rowClass}" data-group="${group}" ${checked ? "checked" : ""} onchange="toggleInvoicePickAll('${rowClass}', '${group}', this.checked)" />
                      <span class="flex-1">${tx("Select all ({n})", { n: count })}</span>
                    </label>`;

        const renderPickerList = (records, coveredMap, rowFn, emptyText, rowClass) => {
          const fresh = records.filter((r) => !coveredMap.has(r.id));
          const billed = records.filter((r) => coveredMap.has(r.id));
          let html =
            fresh.length === 0
              ? `<p class="text-xs text-slate-400 italic">${emptyText}</p>`
              : (fresh.length > 1 ? selectAllRow(rowClass, "fresh", fresh.length, true) : "") +
                fresh.map((r) => rowFn(r, null)).join("");
          if (billed.length > 0) {
            html += `
                    <details class="mt-1">
                      <summary class="py-3 text-xs text-slate-500 cursor-pointer select-none">${tx("Show {n} already invoiced", { n: billed.length })}</summary>
                      ${billed.length > 1 ? selectAllRow(rowClass, "billed", billed.length, false) : ""}
                      ${billed.map((r) => rowFn(r, coveredMap.get(r.id))).join("")}
                    </details>`;
          }
          return html;
        };

        document.getElementById("invShiftChecklist").innerHTML = renderPickerList(
          matchingLogs,
          coverage.logs,
          shiftRow,
          tx("No uninvoiced shifts in this range."),
          "inv-shift-check",
        );
        document.getElementById("invExpenseChecklist").innerHTML = renderPickerList(
          matchingExpenses,
          coverage.expenses,
          expenseRow,
          tx("No uninvoiced expenses in this range."),
          "inv-expense-check",
        );

        document.getElementById("invRecordsPicker").classList.remove("hidden");
        // Checkboxes start checked, so the calculated amount (if Product
        // Invoice + Calculated mode is already on) should reflect that
        // immediately rather than waiting for the first manual toggle.
        recomputeProductInvoiceAmount();
      }

      // Create Invoice picker: "Select all" checks/unchecks every row of
      // one group ("fresh" = uninvoiced, "billed" = under "Show N already
      // invoiced") in one list (shifts or expenses).
      function toggleInvoicePickAll(rowClass, group, checked) {
        document
          .querySelectorAll(`.${rowClass}[data-${group}]`)
          .forEach((cb) => (cb.checked = !!checked));
        syncInvoicePickAllState(rowClass);
        recomputeProductInvoiceAmount();
      }

      function handleInvoicePickRowChange(rowClass) {
        syncInvoicePickAllState(rowClass);
        recomputeProductInvoiceAmount();
      }

      // Each master is checked when every row of its group is checked,
      // empty when none is, and the dash (indeterminate) state in between.
      function syncInvoicePickAllState(rowClass) {
        document.querySelectorAll(`.inv-select-all[data-target="${rowClass}"]`).forEach((master) => {
          const rows = Array.from(
            document.querySelectorAll(`.${rowClass}[data-${master.dataset.group}]`),
          );
          const n = rows.filter((cb) => cb.checked).length;
          master.checked = rows.length > 0 && n === rows.length;
          master.indeterminate = n > 0 && n < rows.length;
        });
      }

      // Online + signed-in only — server numbering needs both a live
      // network path and an authenticated RPC call (get_next_invoice_number
      // relies on auth.uid()). navigator.onLine is a best-effort browser
      // signal (can be wrong, e.g. captive portals), which is fine here:
      // the RPC call below is itself wrapped in try/catch and falls back
      // to local numbering on any failure, network-related or not.
      async function canUseServerInvoiceNumbering() {
        if (!window.backend || !window.backend.isConfigured() || !navigator.onLine) return false;
        if (typeof getSession !== "function") return false;
        const session = await getSession();
        return !!session;
      }

      // Highest invoice number this device knows about, across every
      // project and including unexported drafts and deleted invoices still
      // in pendingDeletions: numbers are unique per user on the server, not
      // per project. excludeId leaves one invoice out (the one being
      // numbered, so its own placeholder number doesn't count).
      function getHighestKnownInvoiceNumber(excludeId) {
        let max = 0;
        const consider = (inv) => {
          if (!inv || (excludeId !== undefined && excludeId !== null && inv.id === excludeId)) return;
          const n = parseInt(inv.invoiceNumber, 10);
          if (Number.isFinite(n) && n > max) max = n;
        };
        invoices.forEach(consider);
        (pendingDeletions || []).forEach((pd) => {
          if (pd && pd.table === "invoices") consider(pd.record);
        });
        return max;
      }

      // Offline/signed-out fallback number. nextInvoiceNumber is a local
      // counter that never syncs and isn't advanced by pulled invoices, so
      // on its own it can be far behind (a restored or freshly synced
      // device has it at 1). Never suggest a number below one this device
      // already has.
      function getNextLocalInvoiceNumber() {
        return Math.max(Number(nextInvoiceNumber) || 1, getHighestKnownInvoiceNumber() + 1);
      }

      // The server's get_next_invoice_number() is a per-user counter. It is
      // not advanced by invoices pushed with a local (offline) number, so it
      // can hand out a number that's already taken. That is how two
      // invoices ended up as #15 (2026-11-22 local, 2026-11-23 server).
      // Each call is atomic and burns one number, so calling again until
      // the result is above every number this device knows both avoids the
      // clash and moves the server counter forward for every device.
      const MAX_SERVER_INVOICE_NUMBER_TRIES = 50;
      async function claimServerInvoiceNumber(excludeId) {
        const highest = getHighestKnownInvoiceNumber(excludeId);
        for (let i = 0; i < MAX_SERVER_INVOICE_NUMBER_TRIES; i++) {
          const n = Number(await window.backend.nextInvoiceNumber());
          if (Number.isFinite(n) && n > highest) return n;
        }
        throw new Error(
          `Server invoice counter is more than ${MAX_SERVER_INVOICE_NUMBER_TRIES} behind #${highest}`,
        );
      }

      // Another invoice (any project, draft or not) already using this
      // number, or null.
      function findInvoiceUsingNumber(number, excludeId) {
        const n = parseInt(number, 10);
        if (!Number.isFinite(n)) return null;
        return (
          invoices.find(
            (inv) => inv.id !== excludeId && parseInt(inv.invoiceNumber, 10) === n,
          ) || null
        );
      }

      async function handleCreateInvoiceSubmit(event) {
        event.preventDefault();

        // Disabled for the (usually brief, but real when offline-detection
        // is slow or the RPC round-trips) async gap below — this form's
        // submit button has no id in the markup, so event.submitter (the
        // actual button that triggered the submit) is used instead of
        // adding one.
        const submitBtn = event.submitter;
        if (submitBtn) submitBtn.disabled = true;

        try {

        const checkedShiftIds = Array.from(
          document.querySelectorAll(".inv-shift-check:checked"),
        ).map((el) => Number(el.value));
        const checkedExpenseIds = Array.from(
          document.querySelectorAll(".inv-expense-check:checked"),
        ).map((el) => Number(el.value));

        const coverage = getInvoiceCoverage(activeProjectId);
        const workItems = logs
          .filter((log) => checkedShiftIds.includes(log.id))
          .map((log) => ({ log, ...billableLogTime(log, coverage) }))
          .map(({ log, hours, rate }) => ({
            id: generateId(),
            sourceLogId: log.id,
            // Saved on the invoice line (syncs inside line_items) so Total
            // Payout Due knows exactly which shift a paid invoice covered —
            // see core/ui.js's computeUnbilledPayout().
            sourceLogSyncId: log.syncId || null,
            // How much of the shift this line bills, kept even if the hours
            // are changed by hand in the preview. Hours added to the shift
            // later are then still owed (getInvoiceCoverage()).
            sourceHours: hours,
            sourceRate: rate,
            date: log.date || "",
            description: log.notes || "Normal Shift",
            // Full-precision hours, not the 2 decimals shown: rounding them
            // here made invoices drift from Total Payout Due. Money is
            // rounded per row instead (workItemAmount(), logPay()), the
            // same way in both, so rows, totals and Payout Due all agree.
            hours,
            rate,
          }));

        const expenseItems = expenses
          .filter((exp) => checkedExpenseIds.includes(exp.id))
          .map((exp) => ({
            id: generateId(),
            sourceExpenseId: exp.id,
            sourceExpenseSyncId: exp.syncId || null,
            description: exp.title,
            amount: Number(exp.amount) || 0,
          }));

        // Server-assigned numbering is now the primary path when online +
        // signed in — it overrides whatever's typed in the Invoice Number
        // field, since the whole point is a number nothing else can also
        // claim (get_next_invoice_number() is atomic per-user server-side).
        // Local numbering (the manual field, or the nextInvoiceNumber
        // counter) is the offline/signed-out fallback only; those drafts
        // get reconciled against the server before their first sync push —
        // see pushPendingOps() in core/sync.js.
        const manualInvNumber = document.getElementById("invNumber").value.trim();
        let invNumber;
        let numberSource;
        if (await canUseServerInvoiceNumbering()) {
          try {
            invNumber = String(await claimServerInvoiceNumber());
            numberSource = "server";
          } catch (e) {
            // Network hiccup mid-call — fall through to the local fallback.
          }
        }
        if (invNumber === undefined) {
          invNumber = manualInvNumber || String(getNextLocalInvoiceNumber());
          numberSource = "local";
          const clash = findInvoiceUsingNumber(invNumber, null);
          if (clash) {
            const field = document.getElementById("invNumber");
            setFieldError(field, invoiceNumberClashMessage(invNumber, clash), null, { keepOnInput: true });
            if (field && field.focus) field.focus();
            return;
          }
        }

        // Product Invoice: auto-create ONE manual line item via the same
        // mechanism addManualLineItem() uses (a plain expenseItems entry),
        // marked isAutoGenerated so toggling this off later can distinguish
        // it from the user's own manual lines. workItems/expenseItems above
        // are untouched either way — the underlying shift/expense selection
        // is always stored for the user's own records, regardless of this
        // toggle; it's purely a rendering decision (see generateInvoiceHTML).
        const isProductInvoice = document.getElementById(
          "invIsProductInvoice",
        ).checked;
        const productAmountMode =
          document.getElementById("invProductAmountMode").value === "manual"
            ? "manual"
            : "calculated";

        if (isProductInvoice) {
          const rawDescription = document.getElementById(
            "invProductDescription",
          ).value;
          const amount =
            parseFloat(document.getElementById("invProductAmount").value) ||
            0;
          expenseItems.push(buildProductInvoiceLineItem(rawDescription, amount));
        }

        const dateIssued =
          document.getElementById("invDateIssued").value ||
          localDateInputValue(new Date());

        invoiceDraft = {
          savedInvoiceId: null,
          projectId: activeProjectId,
          invoiceNumber: invNumber,
          numberSource,
          businessName: document.getElementById("invBusinessName").value.trim(),
          clientDetails: document
            .getElementById("invClientDetails")
            .value.trim(),
          dateIssued,
          dueDate: defaultDueDate(activeProjectId, dateIssued),
          paymentDetails: defaultPaymentDetails(),
          language: "en",
          workItems,
          expenseItems,
          discount: 0,
          includeSignature: !!signatureImage,
          isProductInvoice,
          productAmountMode,
        };

        // Provisional save: persists + queues this invoice for sync right
        // now, before the user has previewed or exported anything. This is
        // what makes A2's background reconciliation possible — a
        // locally-numbered draft (numberSource: "local") can get corrected
        // to a server-authoritative number via pushPendingOps() while
        // still sitting in the "not yet sent" (exported: false) state,
        // rather than the number only ever being checked once a PDF has
        // already gone out. exportInvoiceToPDF() updates this same record
        // (via invoiceDraft.savedInvoiceId, set below) rather than creating
        // a second one. Deliberately excluded from Invoice History
        // (renderInvoiceHistory() filters on `exported`) so an
        // unexported/abandoned draft doesn't show up as if it were sent.
        saveInvoiceRecord(buildInvoiceSnapshot(invoiceDraft), { exported: false });

        closeCreateInvoiceModal();
        openInvoicePreview();

        } finally {
          if (submitBtn) submitBtn.disabled = false;
        }
      }

      // ── Due date and payment details ──

      const DEFAULT_PAYMENT_DAYS = 14;

      // Whole days from one YYYY-MM-DD to another; NaN if either isn't one.
      function daysBetween(fromDay, toDay) {
        const utc = (day) => {
          const m = String(day || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
          return m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : NaN;
        };
        return Math.round((utc(toDay) - utc(fromDay)) / 86400000);
      }

      // The newest sent invoice that has this field set (null = never set).
      // Its value is what the next invoice starts with, so there's no
      // separate setting to keep in sync.
      function lastSentInvoiceWith(field, projectId) {
        return invoices
          .filter(
            (inv) =>
              inv.exported !== false &&
              (inv[field] ?? null) !== null &&
              (!projectId || inv.projectId === projectId),
          )
          .sort((a, b) => invoiceCreatedMs(b) - invoiceCreatedMs(a))[0];
      }

      // Same payment term as this project's last invoice, else 14 days.
      // "" when that invoice was sent without a due date.
      function defaultDueDate(projectId, dateIssued) {
        const last = lastSentInvoiceWith("dueDate", projectId);
        if (last && last.dueDate === "") return "";
        const lastTerm = last ? daysBetween(last.dateIssued, last.dueDate) : NaN;
        const days = lastTerm >= 0 ? lastTerm : DEFAULT_PAYMENT_DAYS;
        const due = new Date(`${dateIssued}T12:00:00`);
        due.setDate(due.getDate() + days);
        return localDateInputValue(due);
      }

      // The same bank details go on every client's invoice.
      function defaultPaymentDetails() {
        const last = lastSentInvoiceWith("paymentDetails");
        return last ? last.paymentDetails : "";
      }

      // Days past the due date: 1 or more = overdue, 0 or less = not yet,
      // null = nothing to wait for (paid, never sent, or no due date).
      function invoiceDaysLate(inv, now = new Date()) {
        if (inv.paid || inv.exported === false || !inv.dueDate) return null;
        const days = daysBetween(inv.dueDate, localDateInputValue(now));
        return Number.isFinite(days) ? days : null;
      }

      function isInvoiceOverdue(inv, now) {
        return invoiceDaysLate(inv, now) > 0;
      }

      // True when a Product Invoice's auto-generated line ("Services
      // Rendered") stands in for the shift rows. The shift rows stay on
      // the invoice as the user's own record (and for Total Payout Due
      // coverage), but they are hidden on the PDF and must not be counted
      // a second time. Counting both is what doubled product invoice totals
      // from 2026-08-08 until this fix (#2, #10, and the unsent draft #13).
      function productLineCoversLabor(draft) {
        return (
          !!draft.isProductInvoice &&
          (draft.expenseItems || []).some((e) => e.isAutoGenerated)
        );
      }

      // Sum of the shift rows (hours x rate) — what the auto line is set to
      // in "calculated" mode. Expense rows are NOT folded in: they are
      // still printed as their own rows on the invoice.
      function workItemsLaborTotal(workItems) {
        return roundCents((workItems || []).reduce((sum, w) => sum + workItemAmount(w), 0));
      }

      // One shift row in whole cents, as printed. Summing unrounded rows
      // gave an invoice whose rows didn't add up to its total (#15: rows
      // $314.59, total $314.60).
      function workItemAmount(w) {
        return roundCents((Number(w.hours) || 0) * (Number(w.rate) || 0));
      }

      function computeInvoiceTotals(draft) {
        const laborSubtotal = productLineCoversLabor(draft)
          ? 0
          : workItemsLaborTotal(draft.workItems);
        const expensesSubtotal = draft.expenseItems.reduce(
          (sum, item) => sum + (Number(item.amount) || 0),
          0,
        );
        const subtotal = laborSubtotal + expensesSubtotal;
        const discount = Number(draft.discount) || 0;
        const total = Math.max(0, subtotal - discount);
        return { laborSubtotal, expensesSubtotal, subtotal, discount, total };
      }

      function buildInvoiceSnapshot(draft) {
        const totals = computeInvoiceTotals(draft);
        return {
          invoiceNumber: draft.invoiceNumber,
          businessName: draft.businessName,
          clientDetails: draft.clientDetails,
          dateIssued: draft.dateIssued,
          dueDate: draft.dueDate,
          paymentDetails: draft.paymentDetails,
          // Rendering-only flag — generateInvoiceHTML() skips the
          // shift-derived work section when true. Doesn't affect which data
          // is stored (see workItems below, always populated in full).
          isProductInvoice: !!draft.isProductInvoice,
          workItems: draft.workItems.map((w) => ({
            ...(w.sourceLogSyncId ? { sourceLogSyncId: w.sourceLogSyncId } : {}),
            ...(Number.isFinite(w.sourceHours)
              ? { sourceHours: w.sourceHours, sourceRate: Number(w.sourceRate) || 0 }
              : {}),
            date: w.date,
            description: w.description,
            hours: Number(w.hours) || 0,
            rate: Number(w.rate) || 0,
            amount: workItemAmount(w),
          })),
          expenseItems: draft.expenseItems.map((e) => ({
            ...(e.sourceExpenseSyncId
              ? { sourceExpenseSyncId: e.sourceExpenseSyncId }
              : {}),
            description: e.description,
            amount: Number(e.amount) || 0,
            // Carried through so a reopened invoice can still tell which
            // line item is the auto-generated one (see reopenInvoice()).
            isAutoGenerated: !!e.isAutoGenerated,
          })),
          laborSubtotal: totals.laborSubtotal,
          expensesSubtotal: totals.expensesSubtotal,
          discount: totals.discount,
          total: totals.total,
          // The signature image itself is stored once in settings, not per
          // draft — only whether to include it is per-invoice.
          signatureImage: draft.includeSignature ? signatureImage : null,
        };
      }

      function openInvoicePreview() {
        if (!invoiceDraft) return;

        document.getElementById("pvBusinessName").value =
          invoiceDraft.businessName;
        document.getElementById("pvClientDetails").value =
          invoiceDraft.clientDetails;
        document.getElementById("pvInvoiceNumber").value =
          invoiceDraft.invoiceNumber;
        document.getElementById("pvDateIssued").value = invoiceDraft.dateIssued;
        document.getElementById("pvDueDate").value = invoiceDraft.dueDate || "";
        document.getElementById("pvPaymentDetails").value =
          invoiceDraft.paymentDetails || "";
        document.getElementById("pvDiscount").value = invoiceDraft.discount;

        // Tells the user their auto-assigned number overrode whatever they
        // typed in the Create modal — see A1 in core/sync.js/CLAUDE.md
        // section 4K. Set once here rather than kept live in
        // renderInvoiceEditor(): numberSource doesn't change mid-edit under
        // any normal flow, so a one-time set on open is enough.
        const numberSourceHint = document.getElementById("pvNumberSourceHint");
        if (numberSourceHint) {
          numberSourceHint.classList.toggle(
            "hidden",
            invoiceDraft.numberSource !== "server",
          );
        }

        const sigWrap = document.getElementById("pvSignatureToggleWrap");
        if (signatureImage) {
          sigWrap.classList.remove("hidden");
          document.getElementById("pvIncludeSignature").checked =
            !!invoiceDraft.includeSignature;
        } else {
          sigWrap.classList.add("hidden");
        }

        setInvoiceLanguage(invoiceDraft.language || "en");

        const modal = document.getElementById("invoicePreviewModal");
        modal.classList.remove("hidden");
        modal.classList.add("flex");
      }

      function updateInvoiceSignatureToggle(checked) {
        invoiceDraft.includeSignature = checked;
        renderInvoiceEditor();
      }

      function closeInvoicePreviewModal() {
        const modal = document.getElementById("invoicePreviewModal");
        modal.classList.add("hidden");
        modal.classList.remove("flex");
      }

      // Same Product Invoice toggle + Calculated/Manual control as the
      // Create modal, mirrored into the Preview/Edit modal so an existing
      // invoice's mode can be changed after the fact, not just at creation.
      // No separate description/amount inputs here (unlike the Create
      // modal) — once invoiceDraft exists, the auto-generated item is just
      // a normal row in the expense table below, already editable through
      // the existing updateExpenseItem()/read-only-when-derived machinery.
      function ensureProductInvoicePreviewUI() {
        if (document.getElementById("pvProductInvoiceSection")) return;

        const anchor = document.getElementById("pvSignatureToggleWrap");
        if (!anchor) return;

        anchor.insertAdjacentHTML(
          "afterend",
          `<div id="pvProductInvoiceSection" class="space-y-2">
            <div class="flex items-center gap-2">
              <input type="checkbox" id="pvIsProductInvoice" onchange="updateInvoiceProductToggle(this.checked)" class="rounded border-slate-300 text-indigo-600 focus:ring-indigo-500" />
              <label for="pvIsProductInvoice" class="text-xs font-medium text-slate-700">Product Invoice (hide shift details from client)</label>
            </div>
            <div id="pvProductAmountModeWrap" class="hidden flex gap-2 ps-6">
              <button type="button" id="pvProductCalcBtn" onclick="updateInvoiceProductAmountMode('calculated')" class="flex-1 py-1.5 text-xs font-semibold rounded-lg transition bg-indigo-600 text-white">Calculated from tracked hours</button>
              <button type="button" id="pvProductManualBtn" onclick="updateInvoiceProductAmountMode('manual')" class="flex-1 py-1.5 text-xs font-semibold rounded-lg transition bg-slate-100 text-slate-600">Manual amount</button>
            </div>
          </div>`,
        );
        translateMarkup(document.getElementById("pvProductInvoiceSection"));
      }

      // Keeps the preview's own checkbox/buttons in sync with invoiceDraft —
      // called on every renderInvoiceEditor() pass (same "resync from the
      // source of truth every render" approach as the totals/table bodies
      // below), so reopening an existing product invoice shows the toggle
      // already correctly set without any extra wiring at reopen time.
      function renderProductInvoicePreviewControls() {
        const checkbox = document.getElementById("pvIsProductInvoice");
        const modeWrap = document.getElementById("pvProductAmountModeWrap");
        if (!checkbox || !modeWrap) return;

        checkbox.checked = !!invoiceDraft.isProductInvoice;
        modeWrap.classList.toggle("hidden", !invoiceDraft.isProductInvoice);

        const calcBtn = document.getElementById("pvProductCalcBtn");
        const manualBtn = document.getElementById("pvProductManualBtn");
        const calculated =
          (invoiceDraft.productAmountMode || "calculated") === "calculated";
        applyProductModeButtonStyles(calcBtn, manualBtn, calculated);
      }

      // Toggling ON: synthesize the auto-generated line item (via the same
      // builder handleCreateInvoiceSubmit() uses) and add it to
      // expenseItems. Toggling OFF: remove ONLY that item — every other
      // manual/discount line item the user added themselves, even while
      // this was on, is left untouched. The shift/expense checklist data
      // underlying workItems is never discarded by this toggle either way
      // (see buildInvoiceSnapshot's comment), so turning it back off always
      // restores the full itemized view with nothing lost.
      function updateInvoiceProductToggle(checked) {
        if (!invoiceDraft) return;

        invoiceDraft.isProductInvoice = checked;

        if (checked) {
          const hasAutoItem = invoiceDraft.expenseItems.some(
            (e) => e.isAutoGenerated,
          );
          if (!hasAutoItem) {
            invoiceDraft.expenseItems.push(
              buildProductInvoiceLineItem("", 0),
            );
          }
          // Matches the Create modal's own toggle-on behavior (see
          // handleProductInvoiceToggle): always resets to "calculated" so a
          // fresh toggle-on starts from a live total, not a stale mode left
          // over from an earlier on/off cycle in this same session.
          invoiceDraft.productAmountMode = "calculated";
        } else {
          invoiceDraft.expenseItems = invoiceDraft.expenseItems.filter(
            (e) => !e.isAutoGenerated,
          );
        }

        renderInvoiceEditor();
      }

      // Switching modes while already on. The actual recompute/discard
      // behavior lives in the reactive block at the top of
      // renderInvoiceEditor() below — it already recomputes the
      // auto-item's amount from every other line item whenever mode is
      // "calculated", and leaves it exactly as-is (so it keeps whatever
      // value it last held) when "manual". That block was written mode-
      // generically from the start, so switching modes here needs nothing
      // more than flipping the field and re-rendering.
      function updateInvoiceProductAmountMode(mode) {
        if (!invoiceDraft) return;
        invoiceDraft.productAmountMode = mode === "manual" ? "manual" : "calculated";
        renderInvoiceEditor();
      }

      // options.keepRows: a single field was just typed into. Rebuilding the
      // row tables would replace the very <input> the user is typing in, so
      // focus was lost after the first keystroke (typing "300" left "3") and
      // the hours field was re-formatted mid-typing. In that case, only the
      // derived cells (row amounts, the calculated product line), the totals
      // and the live preview are refreshed. Structural changes (add/remove a
      // row, product toggle, mode switch, language, reopen) still rebuild.
      function renderInvoiceEditor(options = {}) {
        if (!invoiceDraft) return;

        ensureProductInvoicePreviewUI();
        renderProductInvoicePreviewControls();

        // Product Invoice + "calculated" mode: keep the auto-generated line
        // item's amount derived from every OTHER work/expense item, fresh on
        // every render — the same "recompute, don't cache" pattern
        // computeInvoiceTotals() already uses, applied to one line item
        // instead of the grand total. No-op if the user removed that item.
        if (
          invoiceDraft.isProductInvoice &&
          invoiceDraft.productAmountMode === "calculated"
        ) {
          const autoItem = invoiceDraft.expenseItems.find(
            (e) => e.isAutoGenerated,
          );
          if (autoItem) {
            // Labor only. The other expense rows are printed (and totalled)
            // on their own; folding them in here as well is half of what
            // doubled product invoice totals before.
            autoItem.amount = workItemsLaborTotal(invoiceDraft.workItems);
          }
        }

        if (options.keepRows) {
          refreshInvoiceEditorDerivedCells();
        } else {
        const workBody = document.getElementById("pvWorkItemsBody");
        workBody.innerHTML = invoiceDraft.workItems
          .map((item) => {
            const amount = workItemAmount(item).toFixed(2);
            return `
              <tr>
                <td class="px-2 py-1.5"><input type="text" value="${escapeHtml(item.date)}" oninput="updateWorkItem('${item.id}','date',this.value)" class="w-24 text-xs border border-slate-200 rounded-lg px-2 py-1" /></td>
                <td class="px-2 py-1.5"><input type="text" value="${escapeHtml(item.description)}" oninput="updateWorkItem('${item.id}','description',this.value)" class="w-full text-xs border border-slate-200 rounded-lg px-2 py-1" /></td>
                <td class="px-2 py-1.5"><input type="number" step="0.01" min="0" value="${(Number(item.hours) || 0).toFixed(2)}" oninput="updateWorkItem('${item.id}','hours',this.value)" class="w-16 text-xs border border-slate-200 rounded-lg px-2 py-1" /></td>
                <td class="px-2 py-1.5"><input type="number" step="0.01" min="0" value="${item.rate}" oninput="updateWorkItem('${item.id}','rate',this.value)" class="w-16 text-xs border border-slate-200 rounded-lg px-2 py-1" /></td>
                <td data-work-amount="${item.id}" class="px-2 py-1.5 text-xs font-semibold text-slate-700 whitespace-nowrap">$${amount}</td>
                <td class="px-2 py-1.5 text-end"><button type="button" onclick="removeWorkItem('${item.id}')" class="text-slate-400 hover:text-rose-600"><i class="fa-solid fa-xmark"></i></button></td>
              </tr>`;
          })
          .join("");

        const expenseBody = document.getElementById("pvExpenseItemsBody");
        expenseBody.innerHTML = invoiceDraft.expenseItems
          .map((item) => {
            // The auto-generated line item's amount is derived (not
            // user-entered) while in "calculated" mode — render it as
            // read-only text instead of an editable input so there's no
            // input to edit that would just get overwritten on the next
            // render anyway. Its description stays editable either way.
            const isDerivedAmount =
              item.isAutoGenerated &&
              invoiceDraft.isProductInvoice &&
              invoiceDraft.productAmountMode === "calculated";
            const amountCell = isDerivedAmount
              ? `<span data-expense-amount="${item.id}" class="text-xs font-semibold text-slate-700">$${(Number(item.amount) || 0).toFixed(2)}</span>`
              : `<input type="number" step="0.01" min="0" value="${item.amount}" oninput="updateExpenseItem('${item.id}','amount',this.value)" class="w-24 text-xs border border-slate-200 rounded-lg px-2 py-1" />`;

            return `
              <tr>
                <td class="px-2 py-1.5"><input type="text" value="${escapeHtml(item.description)}" placeholder="${tx("Item name")}" data-expense-desc="${item.id}" oninput="updateExpenseItem('${item.id}','description',this.value)" class="w-full text-xs border border-slate-200 rounded-lg px-2 py-1" /></td>
                <td class="px-2 py-1.5">${amountCell}</td>
                <td class="px-2 py-1.5 text-end"><button type="button" onclick="removeExpenseItem('${item.id}')" class="text-slate-400 hover:text-rose-600"><i class="fa-solid fa-xmark"></i></button></td>
              </tr>`;
          })
          .join("");
        }

        const totals = computeInvoiceTotals(invoiceDraft);
        // A product invoice's shift rows are covered by its services line,
        // so say so instead of showing a labor subtotal of $0.00.
        document.getElementById("pvLaborSubtotal").textContent =
          productLineCoversLabor(invoiceDraft)
            ? tx("In services line")
            : `$${totals.laborSubtotal.toFixed(2)}`;
        document.getElementById("pvExpensesSubtotal").textContent =
          `$${totals.expensesSubtotal.toFixed(2)}`;
        document.getElementById("pvGrandTotal").textContent =
          `$${totals.total.toFixed(2)}`;

        renderInvoiceLivePreview();
      }

      function refreshInvoiceEditorDerivedCells() {
        invoiceDraft.workItems.forEach((item) => {
          const cell = document.querySelector(
            `[data-work-amount="${item.id}"]`,
          );
          if (cell) {
            cell.textContent = `$${workItemAmount(item).toFixed(2)}`;
          }
        });
        invoiceDraft.expenseItems.forEach((item) => {
          const cell = document.querySelector(
            `[data-expense-amount="${item.id}"]`,
          );
          if (cell) cell.textContent = `$${(Number(item.amount) || 0).toFixed(2)}`;
        });
      }

      function updateWorkItem(id, field, value) {
        const item = invoiceDraft.workItems.find((w) => w.id === id);
        if (!item) return;
        item[field] = field === "hours" || field === "rate"
          ? parseFloat(value) || 0
          : value;
        renderInvoiceEditor({ keepRows: true });
      }

      function removeWorkItem(id) {
        invoiceDraft.workItems = invoiceDraft.workItems.filter(
          (w) => w.id !== id,
        );
        renderInvoiceEditor();
      }

      function updateExpenseItem(id, field, value) {
        const item = invoiceDraft.expenseItems.find((e) => e.id === id);
        if (!item) return;
        item[field] = field === "amount" ? parseFloat(value) || 0 : value;
        renderInvoiceEditor({ keepRows: true });
      }

      function removeExpenseItem(id) {
        invoiceDraft.expenseItems = invoiceDraft.expenseItems.filter(
          (e) => e.id !== id,
        );
        renderInvoiceEditor();
      }

      function addManualLineItem() {
        invoiceDraft.expenseItems.push({
          id: generateId(),
          sourceExpenseId: null,
          // Empty, with a placeholder, so the name can be typed straight
          // away (it used to start as "New line item" text that had to be
          // deleted first). The new row's name field gets the focus.
          description: "",
          amount: 0,
        });
        renderInvoiceEditor();
        const added = invoiceDraft.expenseItems[invoiceDraft.expenseItems.length - 1];
        const nameInput = document.querySelector(`[data-expense-desc="${added.id}"]`);
        if (nameInput) nameInput.focus();
      }

      function updateInvoiceDiscount(value) {
        invoiceDraft.discount = parseFloat(value) || 0;
        renderInvoiceEditor({ keepRows: true });
      }

      function setInvoiceLanguage(lang) {
        invoiceDraft.language = lang;
        [
          ["pvLangEnBtn", "en"],
          ["pvLangArBtn", "ar"],
        ].forEach(([btnId, code]) => {
          const btn = document.getElementById(btnId);
          const active = code === lang;
          btn.classList.toggle("bg-indigo-600", active);
          btn.classList.toggle("text-white", active);
          btn.classList.toggle("bg-slate-100", !active);
          btn.classList.toggle("text-slate-600", !active);
        });
        renderInvoiceEditor();
      }

      // Pulls the current header input values into invoiceDraft, then
      // rebuilds the read-only iframe from generateInvoiceHTML() so it
      // always mirrors exactly what Export PDF will produce.
      function renderInvoiceLivePreview() {
        if (!invoiceDraft) return;

        invoiceDraft.businessName =
          document.getElementById("pvBusinessName").value;
        invoiceDraft.clientDetails =
          document.getElementById("pvClientDetails").value;
        invoiceDraft.invoiceNumber =
          document.getElementById("pvInvoiceNumber").value;
        invoiceDraft.dateIssued = document.getElementById("pvDateIssued").value;
        // An older invoice that never had these stays "never set" (null)
        // until something is typed.
        const dueDate = document.getElementById("pvDueDate").value;
        if (dueDate || (invoiceDraft.dueDate ?? null) !== null) invoiceDraft.dueDate = dueDate;
        const paymentDetails = document.getElementById("pvPaymentDetails").value;
        if (paymentDetails || (invoiceDraft.paymentDetails ?? null) !== null) {
          invoiceDraft.paymentDetails = paymentDetails;
        }
        renderInvoiceNumberClashHint();
        renderDueDateHint();

        const snapshot = buildInvoiceSnapshot(invoiceDraft);
        const html = generateInvoiceHTML(snapshot, invoiceDraft.language);
        document.getElementById("invoicePreviewFrame").srcdoc = html;
      }

      // Warns under the preview's Invoice Number field while typing, as
      // soon as the number is used by another invoice. Export still asks
      // before using it (exportInvoiceToPDF()); this just says so earlier.
      // Created here rather than in both shells' markup.
      function invoiceNumberClashMessage(number, clash) {
        return tx("#{number} is already used by another invoice ({date}). Choose another number.", {
          number: String(number).trim(),
          date: (clash.dateIssued || tx("no date")) + (clash.exported === false ? tx(", unsent draft") : ""),
        });
      }

      function renderInvoiceNumberClashHint() {
        const input = document.getElementById("pvInvoiceNumber");
        if (!input || !invoiceDraft) return null;
        const value = String(invoiceDraft.invoiceNumber || "").trim();
        // Re-exporting with the number it already has is always fine (e.g.
        // an invoice kept with "Keep both numbers"): only a new or changed
        // number is checked.
        const saved = invoices.find((inv) => inv.id === invoiceDraft.savedInvoiceId);
        const unchanged = !!saved && String(saved.invoiceNumber).trim() === value;
        const clash = unchanged ? null : findInvoiceUsingNumber(value, invoiceDraft.savedInvoiceId);
        const message = !value
          ? tx("Enter an invoice number.")
          : clash
            ? invoiceNumberClashMessage(value, clash)
            : "";
        setFieldError(input, message, null, { keepOnInput: true });
        return message || null;
      }

      function renderDueDateHint() {
        const early = daysBetween(invoiceDraft.dateIssued, invoiceDraft.dueDate) < 0;
        const message = early ? tx("The due date is before the issue date.") : "";
        setFieldError(document.getElementById("pvDueDate"), message, null, { keepOnInput: true });
        return message || null;
      }

      // Builds the fully self-contained invoice document (inline styles, no
      // CDN dependency) used for BOTH the on-screen iframe preview and the
      // PDF export, so what's previewed is exactly what gets printed.
      function generateInvoiceHTML(invoiceData, lang) {
        const t = INVOICE_I18N[lang] || INVOICE_I18N.en;
        const isRTL = lang === "ar";
        const dir = isRTL ? "rtl" : "ltr";

        // Column order in the markup below is always the natural
        // date->description->...->amount sequence, in BOTH languages. CSS
        // table layout automatically reverses visual column order when
        // `direction: rtl` applies (inherited here from <html dir="rtl">) —
        // that's the actual mechanism that flips columns for Arabic. Manually
        // reversing this array as well would double-flip it back to the
        // wrong (LTR) order while dir="rtl" is active.
        const workHeaders = [t.date, t.description, t.hours, t.rate, t.amount]
          .map((h) => `<th>${escapeHtmlForInvoice(h)}</th>`)
          .join("");

        const workRows = invoiceData.workItems
          .map((item) => {
            const cells = [
              escapeHtmlForInvoice(item.date),
              escapeHtmlForInvoice(localizeDefaultDescription(item.description, lang)),
              item.hours.toFixed(2),
              `$${item.rate.toFixed(2)}`,
              `$${item.amount.toFixed(2)}`,
            ];
            return `<tr>${cells.map((c) => `<td>${c}</td>`).join("")}</tr>`;
          })
          .join("");

        const expenseHeaders = [t.description, t.amount]
          .map((h) => `<th>${escapeHtmlForInvoice(h)}</th>`)
          .join("");

        const expenseRows = invoiceData.expenseItems
          .map((item) => {
            const cells = [
              escapeHtmlForInvoice(localizeDefaultDescription(item.description, lang)),
              `$${item.amount.toFixed(2)}`,
            ];
            return `<tr>${cells.map((c) => `<td>${c}</td>`).join("")}</tr>`;
          })
          .join("");

        // Product Invoice mode hides shift-derived rows from the
        // client-facing document entirely — the underlying data is still
        // fully present on invoiceData.workItems (see buildInvoiceSnapshot),
        // this is purely a rendering decision. Expense/manual line items
        // (including the auto-generated Product Invoice line item, which is
        // just a normal entry in expenseItems) render through the existing
        // expense path below, unaffected.
        const workSection =
          !invoiceData.isProductInvoice && invoiceData.workItems.length
            ? `
            <h2>${escapeHtmlForInvoice(t.workSummary)}</h2>
            <table class="items" dir="${dir}">
              <thead><tr>${workHeaders}</tr></thead>
              <tbody>${workRows}</tbody>
            </table>`
            : "";

        const expenseSection = invoiceData.expenseItems.length
          ? `
            <h2>${escapeHtmlForInvoice(t.expenses)}</h2>
            <table class="items" dir="${dir}">
              <thead><tr>${expenseHeaders}</tr></thead>
              <tbody>${expenseRows}</tbody>
            </table>`
          : "";

        // signatureImage is the raw base64 data URL (not user-authored
        // text), so it's inserted directly rather than through
        // escapeHtmlForInvoice — same precedent as the existing expense
        // attachment viewer (viewAttachment) elsewhere in this file.
        const signatureSection = invoiceData.signatureImage
          ? `
            <div class="signature-block">
              <div><img src="${invoiceData.signatureImage}" alt="${escapeHtmlForInvoice(t.authorizedSignature)}" /></div>
              <div class="signature-line"></div>
              <div class="signature-label">${escapeHtmlForInvoice(t.authorizedSignature)}</div>
            </div>`
          : "";

        const paymentSection = String(invoiceData.paymentDetails || "").trim()
          ? `
            <div class="payment-details">
              <div class="label">${escapeHtmlForInvoice(t.paymentDetails)}</div>
              <div class="details">${escapeHtmlForInvoice(invoiceData.paymentDetails.trim())}</div>
            </div>`
          : "";

        return `<!doctype html>
<html lang="${lang}" dir="${dir}">
<head>
<meta charset="UTF-8" />
<title>${escapeHtmlForInvoice(t.invoice)} ${escapeHtmlForInvoice(invoiceData.invoiceNumber)}</title>
<style>
  * { box-sizing: border-box; }
  body {
    font-family: "Segoe UI", Tahoma, Arial, sans-serif;
    color: #1e293b;
    margin: 0;
    padding: 40px;
    direction: ${dir};
  }
  .header {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    border-bottom: 3px solid #4f46e5;
    padding-bottom: 20px;
    margin-bottom: 24px;
  }
  .header h1 { font-size: 26px; margin: 0 0 4px 0; color: #4f46e5; }
  .business-name { font-size: 15px; font-weight: 600; color: #334155; }
  .meta { text-align: ${isRTL ? "left" : "right"}; font-size: 12px; color: #64748b; }
  .meta div { margin-bottom: 4px; }
  .bill-to { margin-bottom: 28px; }
  .payment-details { margin-top: 28px; break-inside: avoid; }
  .bill-to .label, .payment-details .label {
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: #94a3b8;
    margin-bottom: 4px;
  }
  .bill-to .details, .payment-details .details { font-size: 13px; color: #334155; white-space: pre-line; }
  /* Each line keeps its own direction, so an IBAN reads correctly on the
     Arabic invoice too. */
  .payment-details .details { unicode-bidi: plaintext; text-align: ${isRTL ? "right" : "left"}; }
  h2 {
    font-size: 13px;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: #4f46e5;
    margin: 24px 0 10px 0;
  }
  table.items { width: 100%; border-collapse: collapse; font-size: 12px; margin-bottom: 8px; }
  table.items th {
    background: #f1f5f9;
    color: #64748b;
    text-transform: uppercase;
    font-size: 10px;
    padding: 8px 10px;
    text-align: ${isRTL ? "right" : "left"};
    border-bottom: 1px solid #e2e8f0;
  }
  table.items td {
    padding: 8px 10px;
    border-bottom: 1px solid #f1f5f9;
    text-align: ${isRTL ? "right" : "left"};
  }
  .totals {
    margin-top: 20px;
    width: 280px;
    /* LTR: pinned right (margin-left auto pushes it flush right).
       RTL: mirrored to the left, matching .signature-block's flip. */
    margin-left: ${isRTL ? "0" : "auto"};
    margin-right: ${isRTL ? "auto" : "0"};
    font-size: 13px;
  }
  .totals .row { display: flex; justify-content: space-between; padding: 6px 0; color: #475569; }
  .totals .grand {
    border-top: 2px solid #4f46e5;
    margin-top: 6px;
    padding-top: 10px;
    font-size: 16px;
    font-weight: 700;
    color: #1e293b;
  }
  .signature-block {
    margin-top: 40px;
    /* Mirrors to the same side the rest of the RTL layout reads from,
       instead of staying pinned to one physical side in both languages. */
    text-align: ${isRTL ? "right" : "left"};
  }
  .signature-block img {
    max-height: 70px;
    max-width: 220px;
    object-fit: contain;
  }
  .signature-line {
    display: inline-block;
    width: 220px;
    border-top: 1px solid #94a3b8;
    margin-top: 6px;
  }
  .signature-label {
    font-size: 11px;
    color: #64748b;
    margin-top: 4px;
  }
  .footer {
    margin-top: 48px;
    text-align: center;
    font-size: 12px;
    color: #94a3b8;
    border-top: 1px solid #e2e8f0;
    padding-top: 16px;
  }

  /* Print-only (web platform's window.print(), and — since printToPDF is
     also a print rendering pass — this affects the Electron PDF too, which
     is fine: printBackground:true already forces background colors there
     and its margins are already 0, so this just matches the desktop output
     rather than changing it. Deliberately does NOT touch margin-left,
     margin-right, or text-align anywhere (those are the RTL-mirroring
     properties on .totals/.signature-block/table.items th/td) so this
     cannot reintroduce the RTL double-flip regression from before — the
     existing dir="${dir}"-driven mirroring simply carries through
     untouched into print. */
  @media print {
    @page {
      size: A4;
      margin: 0;
    }
    body {
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
  }
</style>
</head>
<body>
  <div class="header">
    <div>
      <h1>${escapeHtmlForInvoice(t.invoice)}</h1>
      <div class="business-name">${escapeHtmlForInvoice(invoiceData.businessName)}</div>
    </div>
    <div class="meta">
      <div><strong>${escapeHtmlForInvoice(t.invoiceNumber)}:</strong> ${escapeHtmlForInvoice(invoiceData.invoiceNumber)}</div>
      <div><strong>${escapeHtmlForInvoice(t.dateIssued)}:</strong> ${escapeHtmlForInvoice(invoiceData.dateIssued)}</div>
      ${invoiceData.dueDate ? `<div><strong>${escapeHtmlForInvoice(t.dueDate)}:</strong> ${escapeHtmlForInvoice(invoiceData.dueDate)}</div>` : ""}
    </div>
  </div>

  <div class="bill-to">
    <div class="label">${escapeHtmlForInvoice(t.billTo)}</div>
    <div class="details">${escapeHtmlForInvoice(invoiceData.clientDetails)}</div>
  </div>

  ${workSection}
  ${expenseSection}

  <div class="totals">
    <div class="row"><span>${escapeHtmlForInvoice(t.subtotal)}</span><span>$${(invoiceData.laborSubtotal + invoiceData.expensesSubtotal).toFixed(2)}</span></div>
    ${invoiceData.discount ? `<div class="row"><span>${escapeHtmlForInvoice(t.discount)}</span><span>-$${invoiceData.discount.toFixed(2)}</span></div>` : ""}
    <div class="row grand"><span>${escapeHtmlForInvoice(t.total)}</span><span>$${invoiceData.total.toFixed(2)}</span></div>
  </div>

  ${paymentSection}

  ${signatureSection}

  <div class="footer">${escapeHtmlForInvoice(t.thankYou)}</div>
</body>
</html>`;
      }

      async function exportInvoiceToPDF() {
        if (!invoiceDraft) return;
        // Platform-agnostic: never call window.invoiceAPI (Electron-specific)
        // directly from core/. Every platform shell (Electron today, a future
        // PWA/Capacitor shell later) must define window.platformAdapter.exportPDF.
        if (!window.platformAdapter || typeof window.platformAdapter.exportPDF !== "function") {
          alert(tx("PDF export isn't available — try restarting the app."));
          return;
        }

        renderInvoiceLivePreview(); // ensure latest header edits are captured

        const exportBtn = document.getElementById("pvExportBtn");
        exportBtn.disabled = true;
        const originalLabel = exportBtn.innerHTML;
        exportBtn.innerHTML = tx("Exporting...");

        try {
          // A not-yet-sent invoice with a local (offline) number gets a
          // server number now, if we're back online, instead of going out
          // with a number another device may also use. Once exported it is
          // never renumbered (see reconcileInvoiceNumberIfNeeded()).
          const savedIdx = invoices.findIndex(
            (inv) => inv.id === invoiceDraft.savedInvoiceId,
          );
          const saved = savedIdx !== -1 ? invoices[savedIdx] : null;
          if (
            invoiceDraft.numberSource === "local" &&
            !(saved && saved.exported === true) &&
            (await canUseServerInvoiceNumbering())
          ) {
            try {
              const n = String(await claimServerInvoiceNumber(invoiceDraft.savedInvoiceId));
              invoiceDraft.invoiceNumber = n;
              invoiceDraft.numberSource = "server";
              if (saved) {
                saved.invoiceNumber = n;
                saved.numberSource = "server";
                // Re-queue now: the op already queued still carries the
                // local number, and the export may yet be canceled.
                stampAndSync("invoices", saved);
                persistState();
              }
              const pvInput = document.getElementById("pvInvoiceNumber");
              if (pvInput) pvInput.value = n;
            } catch (e) {
              // Offline after all: keep the local number.
            }
          }

          // Last check before a number reaches a customer: typed in the
          // Create form or the preview, or picked offline.
          // Blocked, not just warned: the field shows why, in red, and gets
          // focus. A duplicate that really must stay goes through Sync
          // Conflicts' "Keep both numbers" instead.
          if (renderInvoiceNumberClashHint()) {
            const field = document.getElementById("pvInvoiceNumber");
            if (field && field.focus) field.focus();
            return;
          }
          if (renderDueDateHint()) {
            document.getElementById("pvDueDate").focus();
            return;
          }

          const snapshot = buildInvoiceSnapshot(invoiceDraft);
          const html = generateInvoiceHTML(snapshot, invoiceDraft.language);
          const suggestedFileName = `Invoice-${invoiceDraft.invoiceNumber || "draft"}.pdf`;

          const result = await window.platformAdapter.exportPDF(
            html,
            suggestedFileName,
          );

          if (!result.success) {
            if (result.error !== "canceled") {
              alert(tx("PDF export failed: {error}", { error: tx(result.error || "Unknown error") }));
            }
            return;
          }

          showInHistory("invoices", snapshot);
          saveInvoiceRecord(snapshot, { exported: true });
          alert(`${tx("Invoice exported to:")}\n${tx(result.filePath)}`);
        } catch (err) {
          alert(tx("PDF export failed: {error}", { error: tx(err.message) }));
        } finally {
          exportBtn.disabled = false;
          exportBtn.innerHTML = originalLabel;
        }
      }

      // options.exported, when passed, always wins — the two real callers
      // (the provisional save in handleCreateInvoiceSubmit() and the
      // post-export save in exportInvoiceToPDF()) both pass it explicitly.
      // On an update with nothing passed, the existing record's value
      // carries over rather than defaulting — an already-tracked
      // exported/numberSource state should never quietly flip back.
      function saveInvoiceRecord(snapshot, options = {}) {
        const now = new Date().toISOString();
        const enteredNumber = parseInt(invoiceDraft.invoiceNumber, 10);
        const existingIdx = invoiceDraft.savedInvoiceId
          ? invoices.findIndex((inv) => inv.id === invoiceDraft.savedInvoiceId)
          : -1;

        const exported =
          options.exported !== undefined
            ? options.exported
            : existingIdx !== -1
              ? invoices[existingIdx].exported
              : true; // conservative default for any other/future caller — never renumber by surprise

        const numberSource =
          existingIdx !== -1
            ? invoices[existingIdx].numberSource || "local"
            : invoiceDraft.numberSource || "local";

        const record = {
          id: invoiceDraft.savedInvoiceId || Date.now(),
          projectId: invoiceDraft.projectId || activeProjectId,
          invoiceNumber: invoiceDraft.invoiceNumber,
          numberSource,
          exported,
          clientDetails: invoiceDraft.clientDetails,
          businessName: invoiceDraft.businessName,
          dateIssued: invoiceDraft.dateIssued,
          dueDate: invoiceDraft.dueDate ?? null,
          paymentDetails: invoiceDraft.paymentDetails ?? null,
          language: invoiceDraft.language,
          isProductInvoice: !!invoiceDraft.isProductInvoice,
          productAmountMode: invoiceDraft.productAmountMode || "calculated",
          lineItems: [
            ...snapshot.workItems.map((w) => ({ type: "work", ...w })),
            ...snapshot.expenseItems.map((e) => ({ type: "expense", ...e })),
          ],
          discount: snapshot.discount,
          subtotal: snapshot.laborSubtotal + snapshot.expensesSubtotal,
          total: snapshot.total,
          // Re-saving (e.g. reopening a paid invoice to tweak a line item)
          // must not silently reset payment status back to unpaid — only
          // toggleInvoicePaid() ever changes these.
          paid: existingIdx !== -1 ? !!invoices[existingIdx].paid : false,
          paidAt: existingIdx !== -1 ? invoices[existingIdx].paidAt || null : null,
          // Set only by "Keep both numbers" (core/sync.js's
          // keepBothInvoiceNumbers()). A re-export must carry it over, or
          // the next push would collide on the shared number again.
          allowDuplicateNumber:
            existingIdx !== -1 ? !!invoices[existingIdx].allowDuplicateNumber : false,
          // Only the on/off choice is saved, never the image itself — it
          // stays stored once in settings (signatureImage) and is resolved
          // fresh whenever this invoice is reopened or re-exported.
          includeSignature: !!invoiceDraft.includeSignature,
          createdAt: existingIdx !== -1 ? invoices[existingIdx].createdAt : now,
          updatedAt: now,
        };

        const priorRecord = existingIdx !== -1 ? invoices[existingIdx] : null;
        // Renumbering an invoice that already has a server row: the live
        // upsert_invoice never updates invoice_number after the first
        // insert (see migration 007's header), so the new number would
        // stay local while every other device keeps the old one. Instead
        // the old row is soft-deleted and the invoice is saved as a new
        // record (new id + syncId) under the new number. Paid status,
        // createdAt and line items carry over; the old conflict entry and
        // any "keep both numbers" flag go with the old row.
        const isRenumber =
          !!priorRecord &&
          !!priorRecord.syncId &&
          String(record.invoiceNumber).trim() !== String(priorRecord.invoiceNumber).trim();

        if (isRenumber) {
          const tombstone = { ...priorRecord, deletedAt: getMsTimestamp() };
          stampAndSync("invoices", tombstone);
          pendingDeletions.push({
            table: "invoices",
            id: priorRecord.id,
            deletedAt: tombstone.deletedAt,
            synced: false,
            record: { ...tombstone },
          });
          clearSyncConflict("invoices", priorRecord.id);
          let newId = Date.now();
          while (invoices.some((inv) => inv.id === newId)) newId += 1;
          record.id = newId;
          // "manual": chosen by the user, so never auto-renumbered
          // (reconcile and export only renumber "local").
          record.numberSource = "manual";
          record.allowDuplicateNumber = false;
          invoices[existingIdx] = record;
          invoiceDraft.savedInvoiceId = record.id;
        } else if (existingIdx !== -1) {
          // Preserve the existing syncId so this push updates the same
          // server row rather than stampAndSync minting a fresh one below.
          record.syncId = invoices[existingIdx].syncId;
          // Changing the number is exactly how a user is meant to resolve
          // a flagged conflict (see CLAUDE.md's syncConflicts section) —
          // capture the prior number before it's overwritten below so
          // that can be detected and the notification cleared once they
          // do, rather than it lingering until some other cleanup path.
          const priorNumber = invoices[existingIdx].invoiceNumber;
          invoices[existingIdx] = record;
          if (
            record.invoiceNumber !== priorNumber &&
            hasSyncConflict("invoices", record.id)
          ) {
            clearSyncConflict("invoices", record.id);
          }
        } else {
          invoices.unshift(record);
          invoiceDraft.savedInvoiceId = record.id;
        }
        stampAndSync("invoices", record);

        if (!isNaN(enteredNumber)) {
          nextInvoiceNumber = Math.max(nextInvoiceNumber, enteredNumber + 1);
        }
        businessName = invoiceDraft.businessName;
        stampAndSyncSettings();

        // Remember this project's Product Invoice description for next
        // time — only if the auto-generated line item is still present (the
        // user may have removed it manually in the preview, in which case
        // there's nothing worth remembering).
        if (invoiceDraft.isProductInvoice) {
          const autoItem = invoiceDraft.expenseItems.find(
            (e) => e.isAutoGenerated,
          );
          if (autoItem && autoItem.description) {
            setProjectLastProductInvoiceDescription(
              invoiceDraft.projectId,
              autoItem.description,
            );
          }
        }

        persistState();
        renderInvoiceHistory();
      }

      // Scoped to the active project, same as the shift/expense tables —
      // otherwise switching projects would still show another client's
      // invoice history, which defeats the point of separating them.
      // Invoice History order: newest issue date first, then the higher
      // invoice number, then the newer createdAt. The invoices[] array
      // itself is in arrival order (a pulled invoice is unshift()ed, a
      // renumbered one keeps its old slot), so rendering it as-is put
      // e.g. #10 (2026-09-02) above #20 after #10 was edited on another
      // device. Display-only: invoices[] is never reordered.
      function invoiceDateSortKey(inv) {
        const raw = String(inv.dateIssued || "").trim();
        const iso = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
        if (iso) return Date.UTC(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));
        const parsed = raw ? new Date(raw).getTime() : NaN;
        if (Number.isFinite(parsed)) return parsed;
        return invoiceCreatedMs(inv);
      }

      // Unlike getMsTimestamp(), a missing/unparseable value is 0, not "now".
      function invoiceCreatedMs(inv) {
        const v = inv.createdAt;
        const ms = typeof v === "number" ? v : v ? new Date(v).getTime() : NaN;
        return Number.isFinite(ms) ? ms : 0;
      }

      function compareInvoicesNewestFirst(a, b) {
        const byDate = invoiceDateSortKey(b) - invoiceDateSortKey(a);
        if (byDate !== 0) return byDate;
        const na = parseFloat(a.invoiceNumber);
        const nb = parseFloat(b.invoiceNumber);
        const byNumber = (Number.isFinite(nb) ? nb : -Infinity) - (Number.isFinite(na) ? na : -Infinity);
        if (byNumber !== 0 && !Number.isNaN(byNumber)) return byNumber;
        return invoiceCreatedMs(b) - invoiceCreatedMs(a);
      }

      function dueText(daysLate, dueDate) {
        if (daysLate > 0) return txCount(daysLate, "{n} day late", "{n} days late");
        return daysLate === 0 ? tx("Due today") : tx("Due {date}", { date: escapeHtml(dueDate) });
      }

      function renderInvoiceHistory() {
        const tbody = document.getElementById("invoiceHistoryBody");
        const emptyState = document.getElementById("emptyInvoiceState");
        if (!tbody || !emptyState) return;

        // exported !== false (not "=== true") so pre-v5 records — which
        // never had the field and were always born already-exported under
        // the old export-gated flow — still show up without needing their
        // own special case; only an explicit false (a provisional,
        // not-yet-sent draft — see handleCreateInvoiceSubmit()) is hidden.
        const activeInvoices = invoices.filter(
          (inv) => inv.projectId === activeProjectId && inv.exported !== false,
        ).sort(compareInvoicesNewestFirst);

        emptyState.classList.toggle("hidden", activeInvoices.length > 0);

        renderHistory("invoices", tbody, activeInvoices, (inv) => {
          const clientFirstLine = (inv.clientDetails || "").split("\n")[0] || "—";
          const daysLate = invoiceDaysLate(inv);
          const statusBadge = inv.paid
            ? `<span class="px-2 py-1 text-xs rounded-lg font-medium bg-emerald-50 text-emerald-700 border border-emerald-200">${tx("Paid")}</span>`
            : daysLate > 0
            ? `<span class="px-2 py-1 text-xs rounded-lg font-medium bg-rose-50 text-rose-700 border border-rose-200">${tx("Overdue")}</span>`
            : `<span class="px-2 py-1 text-xs rounded-lg font-medium bg-amber-50 text-amber-700 border border-amber-200">${tx("Outstanding")}</span>`;
          const dueNote =
            daysLate === null
              ? ""
              : `<div class="mt-1 text-xs ${daysLate > 0 ? "text-rose-700" : "text-slate-500"}">${dueText(daysLate, inv.dueDate)}</div>`;
          const tr = document.createElement("tr");
          tr.className = "hover:bg-slate-50/80 transition";
          tr.innerHTML = `
            <td class="px-6 py-4 font-medium text-slate-800 whitespace-nowrap">#${escapeHtml(String(inv.invoiceNumber))}</td>
            <td class="px-6 py-4 text-slate-600">${escapeHtml(clientFirstLine)}</td>
            <td class="px-6 py-4 whitespace-nowrap">${escapeHtml(inv.dateIssued || "")}</td>
            <td class="px-6 py-4 font-semibold text-emerald-600 whitespace-nowrap">$${(Number(inv.total) || 0).toFixed(2)}</td>
            <td class="px-6 py-4 whitespace-nowrap"><span class="px-2 py-1 text-xs rounded-lg font-medium bg-slate-100 text-slate-600">${inv.language === "ar" ? "AR" : "EN"}</span></td>
            <td class="px-6 py-4 whitespace-nowrap"><div>${statusBadge}${dueNote}</div></td>
            <td class="px-6 py-4 text-end whitespace-nowrap">
              <div class="flex items-center justify-end gap-1">
                <button onclick="toggleInvoicePaid(${inv.id})" class="${inv.paid ? "text-emerald-600 hover:text-slate-500" : "text-slate-400 hover:text-emerald-600"} transition px-2 py-1" title="${inv.paid ? tx("Mark as Unpaid") : tx("Mark as Paid")}">
                  <i class="fa-solid fa-circle-dollar-to-slot"></i>
                </button>
                <button onclick="reopenInvoice(${inv.id})" class="text-slate-400 hover:text-indigo-600 transition px-2 py-1" title="${tx("Reopen Invoice")}">
                  <i class="fa-solid fa-arrow-up-right-from-square"></i>
                </button>
                <button onclick="confirmDeleteInvoice(${inv.id})" class="text-slate-400 hover:text-rose-600 transition px-2 py-1" title="${tx("Delete Invoice")}">
                  <i class="fa-solid fa-trash-can"></i>
                </button>
              </div>
            </td>
          `;
          return tr;
        });
      }

      // Toggle only — mistakes/accidental clicks should be reversible
      // without editing raw storage. Only an already-exported invoice is
      // eligible: an unexported provisional draft (see CLAUDE.md section
      // 4K) was never sent, so nothing could have been paid yet. Enforced
      // here, not just by the UI only showing this control for exported
      // rows in renderInvoiceHistory() — the function itself must not
      // trust the caller.
      function toggleInvoicePaid(id) {
        const inv = invoices.find((i) => i.id === id);
        if (!inv || !inv.exported) return;

        inv.paid = !inv.paid;
        inv.paidAt = inv.paid ? new Date().toISOString() : null;
        stampAndSync("invoices", inv);
        persistState();
        renderInvoiceHistory();
        renderStats();
      }

      function reopenInvoice(id) {
        const inv = invoices.find((i) => i.id === id);
        if (!inv) return;

        invoiceDraft = {
          savedInvoiceId: inv.id,
          projectId: inv.projectId || activeProjectId,
          invoiceNumber: inv.invoiceNumber,
          businessName: inv.businessName || businessName,
          clientDetails: inv.clientDetails || "",
          dateIssued: inv.dateIssued,
          dueDate: inv.dueDate ?? null,
          paymentDetails: inv.paymentDetails ?? null,
          language: inv.language || "en",
          // Older saved invoices (before this feature existed) won't have
          // these fields — default to non-product-invoice behavior.
          isProductInvoice: !!inv.isProductInvoice,
          productAmountMode: inv.productAmountMode || "calculated",
          workItems: inv.lineItems
            .filter((li) => li.type === "work")
            .map((li) => ({
              id: generateId(),
              sourceLogId: null,
              sourceLogSyncId: li.sourceLogSyncId || null,
              sourceHours: li.sourceHours,
              sourceRate: li.sourceRate,
              date: li.date,
              description: li.description,
              hours: Number(li.hours) || 0,
              rate: Number(li.rate) || 0,
            })),
          expenseItems: inv.lineItems
            .filter((li) => li.type === "expense")
            .map((li) => ({
              id: generateId(),
              sourceExpenseId: null,
              sourceExpenseSyncId: li.sourceExpenseSyncId || null,
              description: li.description,
              amount: Number(li.amount) || 0,
              isAutoGenerated: !!li.isAutoGenerated,
            })),
          discount: Number(inv.discount) || 0,
          // Older saved invoices (before this feature existed) won't have
          // this field — fall back to whatever's currently stored.
          includeSignature:
            inv.includeSignature !== undefined
              ? inv.includeSignature
              : !!signatureImage,
        };

        openInvoicePreview();
      }

      // The Invoice History trash button. Like confirmDeleteLog()/
      // confirmDeleteExpense(): names the invoice before deleting it (it
      // used to delete a sent, even paid, invoice on one click).
      // deleteInvoice() itself stays unconfirmed for internal callers.
      function confirmDeleteInvoice(id) {
        const inv = invoices.find((i) => i.id === id);
        if (!inv) return;
        const total = (Number(inv.total) || 0).toFixed(2);
        const status = inv.paid ? tx("paid") : tx("not paid yet");
        const ok = confirm(
          tx("Delete invoice {invoice}?", {
            invoice: `#${inv.invoiceNumber}${inv.dateIssued ? ` (${inv.dateIssued})` : ""}`,
          }) + "\n\n" +
            tx("Total ${total}, {status}. Its shifts and expenses count as not invoiced again. This cannot be undone.", { total, status }),
        );
        if (ok) deleteInvoice(id);
      }

      function deleteInvoice(id) {
        const record = invoices.find((inv) => inv.id === id);
        if (record) {
          record.deletedAt = getMsTimestamp();
          stampAndSync("invoices", record);
          // Deleting a conflicting invoice is a valid way to resolve it —
          // without this, its syncConflicts entry would outlive the
          // record it refers to, showing up as a permanent "An invoice
          // (no longer in your local history)" ghost in Settings.
          clearSyncConflict("invoices", id);
          // Full snapshot (post-stampAndSync, so syncId/updatedAt/deletedAt
          // are all already set) — not just {table, id, deletedAt}. Needed
          // so reconcileLocalWithServer() (core/sync.js) can rebuild and
          // re-enqueue this exact deletion if the queued op is later lost
          // (e.g. signOut() clearing it) before it ever pushed; the
          // upsert_invoice RPC has no separate delete-by-id form, so
          // {table, id, deletedAt} alone isn't enough to construct a valid
          // push.
          pendingDeletions.push({
            table: "invoices",
            id,
            deletedAt: record.deletedAt,
            synced: false,
            record: { ...record },
          });
        }
        invoices = invoices.filter((inv) => inv.id !== id);
        persistState();
        renderInvoiceHistory();
        // A deleted invoice may have been marked paid — its amount was
        // being subtracted from Total Payout Due (see renderStats()), so
        // that figure needs to be refreshed too, not just the history list.
        renderStats();
      }

