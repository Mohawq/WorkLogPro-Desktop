// core/i18n.js — EN/AR invoice strings (the app's own screens: core/language.js).
// Pure data: the INVOICE_I18N dictionary consumed by
// core/invoicing.js's generateInvoiceHTML(). RTL layout itself is handled
// via CSS `direction` inside generateInvoiceHTML (see invoicing.js) rather
// than by any function living in this file — there was no separate
// standalone "RTL helper" in the original code to extract.

      const INVOICE_I18N = {
        en: {
          invoice: "Invoice",
          billTo: "Bill To",
          invoiceNumber: "Invoice Number",
          dateIssued: "Date Issued",
          dueDate: "Due Date",
          paymentDetails: "Payment Details",
          date: "Date",
          description: "Description",
          hours: "Hours",
          rate: "Rate",
          amount: "Amount",
          workSummary: "Work Summary",
          expenses: "Expenses",
          subtotal: "Subtotal",
          discount: "Discount",
          total: "Total",
          notes: "Notes",
          thankYou: "Thank you for your business",
          authorizedSignature: "Authorized Signature",
        },
        ar: {
          invoice: "فاتورة",
          billTo: "إلى",
          invoiceNumber: "رقم الفاتورة",
          dateIssued: "تاريخ الإصدار",
          dueDate: "تاريخ الاستحقاق",
          paymentDetails: "تفاصيل الدفع",
          date: "التاريخ",
          description: "الوصف",
          hours: "الساعات",
          rate: "السعر",
          amount: "المبلغ",
          workSummary: "ملخص العمل",
          expenses: "المصاريف",
          subtotal: "المجموع الفرعي",
          discount: "الخصم",
          total: "الإجمالي",
          notes: "ملاحظات",
          thankYou: "شكراً لتعاملكم معنا",
          authorizedSignature: "التوقيع المعتمد",
        },
      };

      // The app's own built-in English line descriptions (not user text): the
      // Product Invoice line ("Services Rendered", from
      // buildProductInvoiceLineItem()) and an un-noted shift ("Normal Shift",
      // from handleCreateInvoiceSubmit()). They're stored in English on the
      // invoice, so the Arabic invoice translates them at render time only;
      // the stored data and the English invoice are unchanged. Anything the
      // user typed (shift notes, expense titles, a custom line) is shown as
      // written. Matching ignores case and surrounding spaces.
      const DEFAULT_LINE_DESCRIPTIONS_I18N = {
        "services rendered": { ar: "الخدمات المقدمة" },
        "normal shift": { ar: "دوام عادي" },
        "manual entry": { ar: "إدخال يدوي" },
      };

      function localizeDefaultDescription(description, lang) {
        if (typeof description !== "string") return description;
        const entry =
          DEFAULT_LINE_DESCRIPTIONS_I18N[description.trim().toLowerCase()];
        return (entry && entry[lang]) || description;
      }

      // A shift note as the app's own screens show it.
      function displayNote(note) {
        return localizeDefaultDescription(note, getAppLanguage());
      }
