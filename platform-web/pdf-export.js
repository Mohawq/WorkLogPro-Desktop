// platform-web/pdf-export.js
//
// Web implementation of the platformAdapter.exportPDF method. Unlike the
// Electron adapter, this never produces a file directly — it triggers the
// browser's native print dialog on the same generateInvoiceHTML() output
// used everywhere else, and the user picks "Save as PDF" (or an actual
// printer) themselves from there.
//
// suggestedFileName can't be used to auto-name anything on this platform —
// browser print/save-as-PDF dialogs let the user name the file, with no JS
// hook into that step. Kept as a parameter for interface parity with the
// Electron adapter (core/invoicing.js calls both the same way), and
// intentionally unused rather than worked around with a hack.
//
// Mechanism chosen: open a blank window SYNCHRONOUSLY, before any other
// work, so the browser still counts this as a direct result of the user's
// click and doesn't treat it as a blocked popup — then write the invoice
// HTML into that window via document.write() and call print() on it.
// Chosen over two alternatives:
//   - Hidden same-page iframe + iframe.contentWindow.print(): this is the
//     actual print path most associated with iOS Safari's "known quirks" —
//     blank pages, incomplete content, and inconsistent rendering across
//     browsers are all documented issues with iframe-based printing.
//   - Blob URL + window.open(blobUrl): Safari has a history of treating a
//     Blob URL opened this way as a *download* rather than a navigation,
//     which would defeat the point entirely (no print dialog would appear
//     at all). document.write() sidesteps that because there's no Blob URL
//     involved.
// The invoice document has zero external dependencies (inline <style>, and
// the signature image — if present — is an embedded base64 data URL, not a
// network fetch), so there's no asynchronous "wait for resources to load"
// race to handle either: document.write() + document.close() leaves the
// new window fully ready to print immediately, no onload listener needed.
function webPrintExport(html, suggestedFileName) {
  // Must be the first thing called from the click, before any await, so
  // the popup isn't blocked — see the comment above.
  const printWindow = window.open("", "_blank");

  if (!printWindow) {
    return {
      success: false,
      error:
        "Pop-up blocked — please allow pop-ups for this site and try exporting again.",
    };
  }

  printWindow.document.open();
  printWindow.document.write(html);
  printWindow.document.close();

  // Calling print() as close as possible to the original click (no
  // setTimeout, no extra awaits) matters on iOS Safari, which has been
  // known to show a "this website was blocked for automatic printing"
  // dialog if print() fires too far removed from the user gesture.
  printWindow.focus();
  printWindow.print();

  // Best-effort cleanup once the print dialog is dismissed. `afterprint`
  // fires whether the user actually printed/saved or cancelled — there is
  // no browser API to distinguish the two, so (like the return value below)
  // this can only report "the print dialog was shown," not "a PDF was
  // actually saved."
  printWindow.addEventListener("afterprint", () => {
    printWindow.close();
  });

  return {
    success: true,
    // Not a real path — the web adapter never touches the filesystem. This
    // human-readable string exists only because exportInvoiceToPDF() in
    // core/invoicing.js (intentionally left unmodified — see the platform
    // split rule in CLAUDE.md) interpolates result.filePath directly into
    // its success message.
    filePath: "the location you chose in your browser's print dialog",
  };
}

// ---------------------------------------------------------------------------
// Share a real PDF file (phones / iPhone home-screen app)
// ---------------------------------------------------------------------------
//
// The popup + print() path above is unreliable in an iPhone home-screen
// (standalone) web app: window.open() there doesn't open a normal browser
// window, so the print dialog either shows a blank page or never appears,
// and there's no PDF to send. Where the browser can share files
// (navigator.canShare({ files })), webExportPDF() instead builds an actual
// PDF in the page and hands it to the share sheet (Mail, WhatsApp, Files…).
//
// How the PDF is built: the same generateInvoiceHTML() output is loaded
// into an off-screen, A4-wide iframe, rendered to a canvas by html2canvas,
// and the canvas is cut into A4 pages that jsPDF places as images. The text
// in the PDF is therefore an image (not selectable), but it looks exactly
// like the on-screen preview, including Arabic/RTL, because the browser
// itself lays the document out. Both libraries are vendored (vendor/,
// MIT-licensed, copied in by build.js) and loaded only the first time a PDF
// is shared, so they cost nothing at startup.
//
// Desktop browsers without file sharing keep the print path unchanged.

const PDF_LIB_SCRIPTS = [
  "./vendor/html2canvas-1.4.1.min.js",
  "./vendor/jspdf-4.2.1.umd.min.js",
];
// A4 at 96 CSS px per inch: 210mm x 297mm.
const A4_WIDTH_PX = 794;
const A4_HEIGHT_PX = 1123;
// White space kept at the bottom of every page and the top of every page
// after the first (the invoice's own 40px body padding covers page 1's top).
const PAGE_MARGIN_PX = 40;

let pdfLibsPromise = null;

function loadPdfLibs() {
  if (window.html2canvas && window.jspdf) return Promise.resolve();
  if (!pdfLibsPromise) {
    pdfLibsPromise = PDF_LIB_SCRIPTS.reduce(
      (chain, src) =>
        chain.then(
          () =>
            new Promise((resolve, reject) => {
              const script = document.createElement("script");
              script.src = src;
              script.onload = resolve;
              script.onerror = () => reject(new Error(`Couldn't load ${src}`));
              document.head.appendChild(script);
            }),
        ),
      Promise.resolve(),
    ).catch((err) => {
      pdfLibsPromise = null; // allow a retry later (e.g. back online)
      throw err;
    });
  }
  return pdfLibsPromise;
}

function canSharePdfFiles() {
  try {
    if (!navigator.share || !navigator.canShare) return false;
    const probe = new File([new Blob(["%PDF-1.4"], { type: "application/pdf" })], "probe.pdf", {
      type: "application/pdf",
    });
    return navigator.canShare({ files: [probe] });
  } catch (e) {
    return false;
  }
}

// Vertical ranges (CSS px) that a page break must not cut through: table
// rows, the header, totals lines, the signature block and the footer.
function collectUnbreakableRanges(doc) {
  const selector = "tr, .header, .totals > *, .totals, .payment-details, .signature-block, .footer, h1, h2, h3, p";
  const ranges = [];
  doc.querySelectorAll(selector).forEach((el) => {
    const rect = el.getBoundingClientRect();
    // Anything taller than half a page can't be kept whole; let it split.
    if (rect.height > 0 && rect.height < A4_HEIGHT_PX / 2) {
      // Keep a section heading on the same page as the start of its table.
      const keepWithNext = /^H[1-3]$/.test(el.tagName) ? 80 : 0;
      ranges.push([rect.top, rect.bottom + keepWithNext]);
    }
  });
  return ranges;
}

// Picks where each page ends: as close to a full page as possible without
// cutting through any of the ranges above. Returns CSS px offsets.
function choosePageBreaks(totalHeight, ranges) {
  const breaks = [];
  let pageTop = 0;
  let capacity = A4_HEIGHT_PX - PAGE_MARGIN_PX;
  while (totalHeight - pageTop > capacity) {
    let cut = pageTop + capacity;
    let moved = true;
    while (moved) {
      moved = false;
      for (const [top, bottom] of ranges) {
        if (top < cut && bottom > cut && top > pageTop) {
          cut = top;
          moved = true;
        }
      }
    }
    if (cut - pageTop < capacity / 4) cut = pageTop + capacity; // give up: avoid near-empty pages
    breaks.push(cut);
    pageTop = cut;
    capacity = A4_HEIGHT_PX - 2 * PAGE_MARGIN_PX;
  }
  return breaks;
}

// Renders the invoice HTML in an off-screen iframe. Returns the canvas plus
// the page-break-safe ranges measured from the same layout.
async function renderInvoiceToCanvas(html) {
  const frame = document.createElement("iframe");
  frame.setAttribute("aria-hidden", "true");
  frame.style.cssText =
    `position:fixed;left:-10000px;top:0;width:${A4_WIDTH_PX}px;` +
    `height:${A4_HEIGHT_PX}px;border:0;visibility:hidden;`;
  document.body.appendChild(frame);
  try {
    await new Promise((resolve) => {
      frame.onload = resolve;
      frame.srcdoc = html;
    });
    const doc = frame.contentDocument;
    // html2canvas draws letter-spaced text one character at a time, which
    // pulls joined Arabic letters apart (the uppercase section labels use
    // letter-spacing). Arabic shouldn't be letter-spaced anyway, so turn it
    // off for RTL documents. Only this off-screen copy is changed.
    if (doc.documentElement.getAttribute("dir") === "rtl") {
      const fix = doc.createElement("style");
      fix.textContent = "* { letter-spacing: 0 !important; }";
      doc.head.appendChild(fix);
    }
    if (doc.fonts && doc.fonts.ready) await doc.fonts.ready;
    const target = doc.documentElement;
    const fullHeight = Math.max(target.scrollHeight, doc.body.scrollHeight);
    const breakRanges = collectUnbreakableRanges(doc);
    const canvas = await window.html2canvas(target, {
      scale: 2,
      backgroundColor: "#ffffff",
      width: A4_WIDTH_PX,
      height: fullHeight,
      windowWidth: A4_WIDTH_PX,
      windowHeight: fullHeight,
      logging: false,
    });
    return { canvas, breakRanges, cssHeight: fullHeight };
  } finally {
    frame.remove();
  }
}

// Cuts the canvas into A4 pages at the chosen breaks and returns the PDF as
// a Blob.
function canvasToPdfBlob({ canvas, breakRanges, cssHeight }) {
  const { jsPDF } = window.jspdf;
  const pdf = new jsPDF({ unit: "mm", format: "a4", orientation: "portrait" });
  const pageWidthMm = 210;
  const scale = canvas.width / A4_WIDTH_PX;
  const edges = [0, ...choosePageBreaks(cssHeight, breakRanges), cssHeight].map((px) =>
    Math.min(canvas.height, Math.round(px * scale)),
  );

  for (let page = 0; page < edges.length - 1; page++) {
    const y = edges[page];
    const sliceHeight = edges[page + 1] - y;
    if (sliceHeight <= 0) continue;
    const slice = document.createElement("canvas");
    slice.width = canvas.width;
    slice.height = sliceHeight;
    const ctx = slice.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, slice.width, slice.height);
    ctx.drawImage(canvas, 0, y, canvas.width, sliceHeight, 0, 0, canvas.width, sliceHeight);
    if (page > 0) pdf.addPage();
    pdf.addImage(
      slice.toDataURL("image/jpeg", 0.92),
      "JPEG",
      0,
      page === 0 ? 0 : (PAGE_MARGIN_PX * pageWidthMm) / A4_WIDTH_PX,
      pageWidthMm,
      (sliceHeight * pageWidthMm) / canvas.width,
    );
  }
  return pdf.output("blob");
}

async function buildInvoicePdfFile(html, suggestedFileName) {
  await loadPdfLibs();
  const rendered = await renderInvoiceToCanvas(html);
  const blob = canvasToPdfBlob(rendered);
  return new File([blob], suggestedFileName || "Invoice.pdf", {
    type: "application/pdf",
  });
}

// iOS only lets share() run shortly after a tap. Building the PDF can take
// longer than that, so if the direct share is refused (NotAllowedError) we
// show a small "PDF ready" sheet and share from that tap instead.
function askToShare(file) {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.className = "bg-slate-900/50 flex items-end sm:items-center justify-center p-4";
    // Position and stacking inline so the sheet sits above the preview
    // modal (z-50) even if the Tailwind CDN hasn't loaded (offline).
    overlay.style.cssText = "position:fixed;inset:0;z-index:60;";
    overlay.innerHTML = `
      <div class="bg-white rounded-2xl w-full max-w-sm p-6 shadow-xl space-y-3 safe-bottom">
        <p class="text-base font-bold text-slate-800">${tx("Your PDF is ready")}</p>
        <p class="text-sm text-slate-500 break-all"></p>
        <button type="button" data-share class="w-full min-h-[44px] py-3 bg-primary text-white font-semibold rounded-xl text-base flex items-center justify-center gap-2">
          <i class="fa-solid fa-share-from-square"></i> ${tx("Share PDF")}
        </button>
        <button type="button" data-cancel class="w-full min-h-[44px] py-3 bg-slate-100 text-slate-700 font-medium rounded-xl text-base">
          ${tx("Cancel")}
        </button>
      </div>`;
    overlay.querySelector("p.text-slate-500").textContent = file.name;
    const finish = (result) => {
      overlay.remove();
      resolve(result);
    };
    overlay.querySelector("[data-share]").addEventListener("click", async () => {
      try {
        await navigator.share({ files: [file], title: file.name.replace(/\.pdf$/i, "") });
        finish({ shared: true });
      } catch (err) {
        if (err && err.name === "AbortError") return; // closed the share sheet: stay here
        finish({ shared: false, error: err && err.message });
      }
    });
    overlay.querySelector("[data-cancel]").addEventListener("click", () =>
      finish({ shared: false, error: "canceled" }),
    );
    document.body.appendChild(overlay);
  });
}

async function webShareExport(html, suggestedFileName) {
  let file;
  try {
    file = await buildInvoicePdfFile(html, suggestedFileName);
  } catch (err) {
    console.error("Building the invoice PDF failed:", err);
    return {
      success: false,
      error: tx("Couldn't build the PDF ({error}). If you're offline, open the app once while online and try again.", { error: err.message }),
    };
  }

  const title = file.name.replace(/\.pdf$/i, "");
  let outcome;
  try {
    await navigator.share({ files: [file], title });
    outcome = { shared: true };
  } catch (err) {
    if (err && err.name === "AbortError") {
      // The share sheet opened and was closed without picking anything.
      outcome = { shared: false, error: "canceled" };
    } else if (err && err.name === "NotAllowedError") {
      outcome = await askToShare(file);
    } else {
      outcome = { shared: false, error: (err && err.message) || "Sharing failed" };
    }
  }

  if (!outcome.shared) return { success: false, error: outcome.error };
  return { success: true, filePath: "the app you picked in the share sheet" };
}

// window.platformAdapter.exportPDF for the web shell.
function webExportPDF(html, suggestedFileName) {
  if (canSharePdfFiles()) return webShareExport(html, suggestedFileName);
  return webPrintExport(html, suggestedFileName);
}
