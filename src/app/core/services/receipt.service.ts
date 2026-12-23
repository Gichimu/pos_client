import { inject, Injectable } from '@angular/core';
import { environment } from '../../../environments/environment';
import { CartItem } from '../models/cart.model';
import { SaleItem } from '../models/sale.model';
import { User } from '../models/user.model';
import { Shift } from '../models/shift.model';
import { PrintAgentService } from './print-agent.service';
import { PrintAlertService } from './print-alert.service';

export interface PrintReceiptData {
  sale: SaleItem;
  cashier: User | null;
  shift: Shift | null;
  cartSnapshot: CartItem[];
  grandTotal: number;
}

export interface VoidReceiptData {
  sale: SaleItem;
  cashier: User | null;
  shift: Shift | null;
}

export interface PrintOptions {
  /** Set to false for reprints that must not reach the kitchen printer. */
  includeKitchen?: boolean;
}

/** Which copy of the sales receipt is being printed. */
type ReceiptCopy = 'customer' | 'cashier';

@Injectable({ providedIn: 'root' })
export class ReceiptService {
  private readonly printAgent = inject(PrintAgentService);
  private readonly printAlerts = inject(PrintAlertService);

  /**
   * Prints a sale as two independent print jobs.
   *
   * Job 1 — counter printer: the customer copy and the cashier copy.
   * Job 2 — kitchen printer: the kitchen order ticket.
   *
   * Both jobs go to their own printer through the local print agent. Without an agent
   * (for example on a developer machine) it falls back to chained browser dialogs, where
   * the cashier picks the printer in each dialog because browsers cannot name one.
   */
  print(data: PrintReceiptData, options: PrintOptions = {}): void {
    void this.dispatchPrintJobs(data, options);
  }

  private async dispatchPrintJobs(
    data: PrintReceiptData,
    options: PrintOptions,
  ): Promise<void> {
    const counterDocuments = [
      {
        title: `Receipt (customer copy) — ${environment.storeName}`,
        html: this.buildReceiptCopyDocument(data, 'customer'),
      },
      {
        title: `Receipt (cashier copy) — ${environment.storeName}`,
        html: this.buildReceiptCopyDocument(data, 'cashier'),
      },
    ];
    const kitchenDocument = {
      title: `Kitchen ticket — ${environment.storeName}`,
      html: this.buildKitchenTicketDocument(data),
    };

    if (await this.printAgent.isAvailable()) {
      const counterPrinted = await this.printAgent.print('counter', counterDocuments);

      if (counterPrinted) {
        if (options.includeKitchen === false) return;

        const kitchenPrinted = await this.printAgent.print('kitchen', [kitchenDocument]);
        // Deliberately no dialog fallback here. A dialog would print the kitchen ticket on
        // the receipt printer, which is exactly the problem this split job set out to end.
        // Better to lose the ticket loudly than to hand the kitchen's work to the counter.
        if (!kitchenPrinted) {
          this.printAlerts.kitchenTicketFailed(this.printAgent.failureReason);
        }
        return;
      }
    }

    // Reaching here means every job is about to open a print dialog, which is why all of
    // them end up on one printer. Say it on screen rather than only in the console.
    this.printAlerts.agentUnavailable(this.printAgent.failureReason);
    this.printWithDialogs(data, options);
  }

  /** Fallback path: two chained print dialogs, one per printer. */
  private printWithDialogs(data: PrintReceiptData, options: PrintOptions): void {
    this.runPrintJob(this.buildReceiptCopiesDocument(data), () => {
      // Returns and other reprints pass includeKitchen: false.
      if (options.includeKitchen === false) return;
      this.runPrintJob(this.buildKitchenTicketDocument(data));
    });
  }

  private buildReceiptCopiesDocument(data: PrintReceiptData): string {
    return this.buildDocument(
      `Receipt — ${environment.storeName}`,
      this.buildReceiptCopies(data),
      `${this.baseStyles()}${this.receiptStyles()}`,
    );
  }

  /** One copy as its own document — the agent prints each as a separate slip. */
  private buildReceiptCopyDocument(data: PrintReceiptData, copy: ReceiptCopy): string {
    return this.buildDocument(
      `Receipt (${copy} copy) — ${environment.storeName}`,
      this.buildReceiptCopy(data, copy),
      `${this.baseStyles()}${this.receiptStyles()}`,
    );
  }

  private buildKitchenTicketDocument(data: PrintReceiptData): string {
    return this.buildDocument(
      `Kitchen ticket — ${environment.storeName}`,
      this.buildKitchenTicket(data),
      `${this.baseStyles()}${this.kitchenStyles()}`,
    );
  }

  /**
   * Runs one print job in an off-screen frame. The frame avoids popup blockers
   * entirely, and `next` only starts after this dialog has been dismissed.
   */
  private runPrintJob(html: string, next?: () => void): void {
    const frame = document.createElement('iframe');
    frame.setAttribute('aria-hidden', 'true');
    frame.setAttribute('tabindex', '-1');
    // Kept off-screen rather than display:none — hidden frames can print blank.
    frame.style.cssText =
      'position:fixed;top:0;left:-10000px;width:400px;height:600px;border:0;';
    document.body.appendChild(frame);

    const win = frame.contentWindow;
    if (!win) {
      frame.remove();
      next?.();
      return;
    }

    let advanced = false;
    const advance = () => {
      if (advanced) return;
      advanced = true;
      frame.remove();
      next?.();
    };

    try {
      win.document.open();
      win.document.write(html);
      win.document.close();
    } catch {
      advance();
      return;
    }

    win.addEventListener?.('afterprint', advance, { once: true });

    // Let the frame lay out before opening the dialog.
    window.setTimeout(() => {
      try {
        win.focus();
        win.print();
      } catch {
        advance();
        return;
      }
      // print() returns after the dialog closes in Chrome, Edge and Firefox.
      advance();
    }, 150);
  }

  // ── Job 1: receipt copies ───────────────────────────────────────────
  private buildReceiptCopies(data: PrintReceiptData): string {
    return [
      this.buildReceiptCopy(data, 'customer'),
      '<div class="copy-break"></div>',
      this.buildReceiptCopy(data, 'cashier'),
    ].join('');
  }

  private buildReceiptCopy(data: PrintReceiptData, copy: ReceiptCopy): string {
    const { sale, cashier, shift, cartSnapshot, grandTotal } = data;

    const cashierName = cashier ? `${cashier.firstName}`.toUpperCase() : 'CASHIER';
    const billNo = sale.saleId ? sale.saleId.slice(-5).toUpperCase() : '00000';
    const now = new Date();
    const shiftDate = shift ? this.formatDate(new Date(shift.startTime)) : this.formatDate(now);
    const saleTime = this.formatTime(now);
    const { gross, vat, levy } = this.taxBreakdown(grandTotal);
    const stars = '*'.repeat(42);
    const copyLabel = copy === 'customer' ? 'CUSTOMER COPY' : 'CASHIER COPY';

    const lineItemsHtml = cartSnapshot
      .map((item) => {
        const qty = item.quantity.toFixed(2);
        const unit = item.product.sellingPrice.toFixed(2);
        const total = (item.quantity * item.product.sellingPrice).toFixed(2);
        const name = item.product.name.toUpperCase();
        return `
          <tr>
            <td class="col-qty">${qty}</td>
            <td class="col-name">${this.escapeHtml(name)}</td>
            <td class="col-unit">${unit}</td>
            <td class="col-total">${total}</td>
          </tr>`;
      })
      .join('');

    return `
      <div class="receipt">
        <p class="rule">${stars}</p>
        <p class="store-name">${this.escapeHtml(environment.storeName)}</p>
        <p class="rule">${stars}</p>
        <p class="center">Cell: ${this.escapeHtml(environment.storePhone)}</p>
        <p class="rule">${stars}</p>

        <p class="copy-band copy-band--${copy}">${copyLabel}</p>

        <p class="rule">${stars}</p>
        <div class="meta-row">
          <span>SERVED BY: ${this.escapeHtml(cashierName)}</span>
          <span>BILL No: ${billNo}</span>
        </div>
        <div class="meta-row">
          <span>SHIFT: ${shiftDate}</span>
          <span>SALE TIME: ${saleTime}</span>
        </div>

        <p class="rule">${stars}</p>

        <table class="items-table">
          <thead>
            <tr>
              <th class="col-qty">QTY</th>
              <th class="col-name">ITEM</th>
              <th class="col-unit">UNIT</th>
              <th class="col-total">TOTAL</th>
            </tr>
          </thead>
          <tbody>
            ${lineItemsHtml}
          </tbody>
        </table>

        <p class="rule">${stars}</p>
        <p class="grand-total">Total: ${grandTotal.toFixed(2)}</p>
        <p class="rule">${stars}</p>

        <div class="meta-row">
          <span>Gross:${gross.toFixed(2)}</span>
          <span>V.A.T(16%): ${vat.toFixed(2)}</span>
        </div>
        <p class="center">Cat Levy(2%): ${levy.toFixed(2)}</p>

        <p class="rule">${stars}</p>
        <p class="center bold">THANK YOU</p>
        <p class="center">This is not an ETR. Request for one</p>
        <p class="rule">${stars}</p>
        <p class="center till">Till: ${this.escapeHtml(environment.tillNumber)}</p>
        <p class="rule">${stars}</p>
      </div>`;
  }

  // ── Job 2: kitchen ticket ───────────────────────────────────────────
  private buildKitchenTicket(data: PrintReceiptData): string {
    const { sale, cashier, shift, cartSnapshot, grandTotal } = data;

    const waiterName = cashier ? `${cashier.firstName}`.trim().toUpperCase() : 'CASHIER';
    const orderNo = sale.saleId ? sale.saleId.slice(-5).toUpperCase() : '00000';
    const now = new Date();
    const shiftDate = shift ? this.formatDate(new Date(shift.startTime)) : this.formatDate(now);
    const printTime = this.formatTimeFull(now);
    const stars = '*'.repeat(38);

    const kotItemsHtml = cartSnapshot
      .map((item) => {
        const name = this.escapeHtml(item.product.name.toUpperCase());
        const qty = this.formatKitchenQty(item.quantity);
        const price = item.product.sellingPrice.toFixed(2);
        const total = (item.quantity * item.product.sellingPrice).toFixed(2);
        return `<li>
          <span class="kot-qty">${qty}</span>
          <span class="kot-name">${name}</span>
          <span class="kot-unit">${price}</span>
          <span class="kot-line">${total}</span>
        </li>`;
      })
      .join('');

    return `
      <div class="kot">
        <div class="kot-banner">KITCHEN</div>
        <p class="rule">${stars}</p>

        <div class="kot-order">
          <span class="kot-order__label">ORDER No</span>
          <span class="kot-order__no">${orderNo}</span>
        </div>

        <p class="rule">${stars}</p>

        <div class="kot-cols">
          <span>PRICE</span>
          <span>TOTAL</span>
        </div>

        <ul class="kot-items">
          ${kotItemsHtml}
        </ul>

        <div class="kot-total">
          <span>TOTAL</span>
          <span>${grandTotal.toFixed(2)}</span>
        </div>

        <p class="rule">${stars}</p>
        <div class="kot-foot"><span>WAITER: ${this.escapeHtml(waiterName)}</span><span>SHIFT: ${shiftDate}</span></div>
        <div class="kot-foot"><span>PRINT TIME: ${printTime}</span></div>
        <p class="rule">${stars}</p>
      </div>`;
  }

  // ── Shared document + styles ────────────────────────────────────────
  private buildDocument(title: string, body: string, styles: string): string {
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>${this.escapeHtml(title)}</title>
  <style>${styles}</style>
</head>
<body>
  ${body}
</body>
</html>`;
  }

  private baseStyles(): string {
    return `
      * { margin: 0; padding: 0; box-sizing: border-box; }

      body {
        font-family: 'Courier New', Courier, monospace;
        font-size: 9pt;
        font-weight: 700;
        background: #fff;
        color: #000;
      }

      .rule {
        font-size: 7.5pt;
        letter-spacing: 0;
        text-align: center;
        margin: 3px 0;
        overflow: hidden;
        white-space: nowrap;
      }

      .center { text-align: center; margin: 2px 0; }
      .bold { font-weight: 700; }

      .meta-row {
        display: flex;
        justify-content: space-between;
        margin: 2px 0;
        font-size: 8.5pt;
        font-weight: 700;
      }

      @page { size: 80mm auto; margin: 0; }

      @media print {
        body { margin: 0; padding: 0; }
      }
    `;
  }

  private receiptStyles(): string {
    return `
      .receipt {
        width: 80mm;
        max-width: 80mm;
        margin: 0 auto;
        padding: 4mm 2mm;
      }

      .store-name {
        text-align: center;
        font-size: 16pt;
        font-weight: 900;
        text-transform: uppercase;
        margin: 6px 0;
        letter-spacing: 0.5px;
      }

      /* The only difference between the two counter copies. */
      .copy-band {
        text-align: center;
        font-size: 9pt;
        font-weight: 700;
        letter-spacing: 1.5px;
        height: 14pt;
        line-height: 14pt;
        margin: 2px 0;
      }
      .copy-band--customer { background: #000; color: #fff; }
      .copy-band--cashier { border: 1.5pt solid #000; line-height: 11pt; }

      .items-table {
        width: 100%;
        border-collapse: collapse;
        margin: 0;
      }

      .items-table th,
      .items-table td {
        padding: 2px 1px;
        font-size: 8.5pt;
      }

      .items-table thead th {
        font-weight: 700;
        border-bottom: 1px solid #000;
        border-top: 1px solid #000;
      }

      .col-qty   { width: 14%; text-align: left; }
      .col-name  { width: 44%; text-align: left; }
      .col-unit  { width: 20%; text-align: right; }
      .col-total { width: 22%; text-align: right; }

      .grand-total, .till {
        text-align: center;
        font-size: 14pt;
        font-weight: 900;
        margin: 4px 0;
      }

      /* Thermal drivers cut at a page boundary, giving one slip per copy. */
      .copy-break {
        break-after: page;
        page-break-after: always;
        height: 0;
        font-size: 0;
        line-height: 0;
      }
    `;
  }

  private kitchenStyles(): string {
    return `
      .kot {
        width: 80mm;
        max-width: 80mm;
        margin: 0 auto;
        padding: 4mm 2mm;
      }

      .kot-banner {
        background: #000;
        color: #fff;
        text-align: center;
        font-size: 29px;
        font-weight: 700;
        letter-spacing: 4px;
        text-indent: 4px;
        line-height: 1.22;
        padding: 4px 0 6px;
      }

      .kot-order { text-align: center; margin: 6px 0 2px; }

      .kot-order__label {
        display: block;
        font-size: 10px;
        letter-spacing: 2px;
        text-indent: 2px;
      }

      .kot-order__no {
        display: block;
        font-size: 27px;
        line-height: 1.12;
        letter-spacing: 3px;
        text-indent: 3px;
      }

      .kot-cols {
        display: flex;
        justify-content: flex-end;
        gap: 6px;
        font-size: 9px;
        letter-spacing: 1.2px;
        padding-bottom: 2px;
        border-bottom: 1px solid #000;
      }
      .kot-cols span:first-child { width: 50px; text-align: right; }
      .kot-cols span:last-child { width: 56px; text-align: right; }

      .kot-items { list-style: none; }

      .kot-items li {
        display: flex;
        align-items: baseline;
        gap: 6px;
        padding: 6px 0 5px;
        border-bottom: 1px dotted #000;
      }
      .kot-items li:last-child { border-bottom: 0; }

      .kot-qty {
        min-width: 28px;
        font-size: 20px;
        line-height: 1;
        font-weight: 700;
      }

      .kot-name {
        flex: 1;
        min-width: 0;
        font-size: 13px;
        line-height: 1.25;
        letter-spacing: 0.2px;
      }

      .kot-unit { width: 50px; text-align: right; font-size: 11px; }
      .kot-line { width: 56px; text-align: right; font-size: 12.5px; }

      .kot-total {
        display: flex;
        justify-content: space-between;
        align-items: baseline;
        margin-top: 3px;
        padding-top: 4px;
        border-top: 2px solid #000;
        font-size: 15px;
        letter-spacing: 0.5px;
      }

      .kot-foot {
        display: flex;
        justify-content: space-between;
        gap: 6px;
        font-size: 10.5px;
        line-height: 1.6;
      }
    `;
  }

  // ── Void receipt ────────────────────────────────────────────────────
  printVoid(data: VoidReceiptData): void {
    const html = this.buildVoidReceiptHtml(data);
    const win = window.open('', '_blank', 'width=400,height=700,toolbar=0,menubar=0,scrollbars=1');
    if (!win) return;
    win.document.write(html);
    win.document.close();
    win.onload = () => {
      win.focus();
      win.print();
      win.onafterprint = () => win.close();
    };
  }

  private buildVoidReceiptHtml(data: VoidReceiptData): string {
    const { sale, cashier, shift } = data;
    const cashierName = cashier ? `${cashier.firstName}`.toUpperCase() : 'CASHIER';
    const billNo = sale.saleId ? sale.saleId.slice(-5).toUpperCase() : '00000';
    const now = new Date();
    const shiftDate = shift
      ? this.formatDate(new Date((shift as any).startTime))
      : this.formatDate(now);
    const saleTime = this.formatTime(now);

    const { gross, vat, levy } = this.taxBreakdown(sale.totalAmount);

    const stars = '*'.repeat(42);

    const lineItemsHtml = sale.items
      .map((item) => {
        const qty = item.quantity.toFixed(2);
        const unit = item.unitPrice.toFixed(2);
        const total = item.subTotal.toFixed(2);
        // productId may arrive as a populated object { _id, name } from the API
        const rawProductId = (item as any).productId;
        const resolvedName =
          (typeof rawProductId === 'object' && rawProductId !== null ? rawProductId.name : null) ??
          item.productName ??
          'ITEM';
        const name = resolvedName.toUpperCase();
        return `<tr>
          <td class="col-qty">${qty}</td>
          <td class="col-name">${this.escapeHtml(name)}</td>
          <td class="col-unit">${unit}</td>
          <td class="col-total">${total}</td>
        </tr>`;
      })
      .join('');

    const receiptBody = `
      <div class="receipt">
        <p class="stars">${stars}</p>
        <p class="store-name">${this.escapeHtml(environment.storeName)}</p>
        <p class="stars">${stars}</p>
        <p class="void-banner">** V O I D E D   S A L E **</p>
        <p class="stars">${stars}</p>
        <p class="center">Cell: ${this.escapeHtml(environment.storePhone)}</p>
        <p class="stars">${stars}</p>

        <div class="meta-row">
          <span>SERVED BY: ${this.escapeHtml(cashierName)}</span>
          <span>BILL No: ${billNo}</span>
        </div>
        <div class="meta-row">
          <span>VOID DATE: ${shiftDate}</span>
          <span>VOID TIME: ${saleTime}</span>
        </div>

        <p class="stars">${stars}</p>

        <table class="items-table">
          <thead>
            <tr>
              <th class="col-qty">QTY</th>
              <th class="col-name">ITEM</th>
              <th class="col-unit">UNIT</th>
              <th class="col-total">TOTAL</th>
            </tr>
          </thead>
          <tbody>${lineItemsHtml}</tbody>
        </table>

        <p class="stars">${stars}</p>
        <p class="grand-total">VOIDED: ${gross.toFixed(2)}</p>
        <p class="stars">${stars}</p>

        <div class="meta-row">
          <span>Gross:${gross.toFixed(2)}</span>
          <span>V.A.T(16%): ${vat.toFixed(2)}</span>
        </div>
        <p class="center">Cat Levy(2%): ${levy.toFixed(2)}</p>

        <p class="stars">${stars}</p>
        <p class="center bold">SALE VOIDED — STOCK RESTORED</p>
        <p class="center">This is not an ETR. Request for one</p>
        <p class="stars">${stars}</p>
        <p class="center till">Till: ${this.escapeHtml(environment.tillNumber)}</p>
        <p class="stars">${stars}</p>
      </div>`;

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>VOID — ${environment.storeName} — ${billNo}</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body { font-family: 'Courier New', Courier, monospace; font-size: 9pt; font-weight: 700; background: #fff; color: #000; }
    .receipt { width: 80mm; max-width: 80mm; margin: 0 auto; padding: 4mm 2mm; position: relative; }
    .stars { font-size: 7.5pt; letter-spacing: 0; text-align: center; margin: 3px 0; overflow: hidden; white-space: nowrap; }
    .store-name { text-align: center; font-size: 16pt; font-weight: 900; text-transform: uppercase; margin: 6px 0; }
    .void-banner { text-align: center; font-size: 11pt; font-weight: 900; margin: 4px 0; letter-spacing: 1px; }
    .center { text-align: center; margin: 2px 0; }
    .bold { font-weight: 700; }
    .meta-row { display: flex; justify-content: space-between; margin: 2px 0; font-size: 8.5pt; font-weight: 700; }
    .items-table { width: 100%; border-collapse: collapse; margin: 0; }
    .items-table th, .items-table td { padding: 2px 1px; font-size: 8.5pt; }
    .items-table thead th { font-weight: 700; border-bottom: 1px solid #000; border-top: 1px solid #000; }
    .col-qty   { width: 14%; text-align: left; }
    .col-name  { width: 44%; text-align: left; }
    .col-unit  { width: 20%; text-align: right; }
    .col-total { width: 22%; text-align: right; }
    .grand-total, .till { text-align: center; font-size: 14pt; font-weight: 900; margin: 4px 0; }
    @media print {
      @page { size: 80mm auto; margin: 0; }
      body { margin: 0; padding: 0; }
      .receipt { width: 80mm; max-width: 80mm; }
    }
  </style>
</head>
<body>
  ${receiptBody}
</body>
</html>`;
  }

  // ── Helpers ─────────────────────────────────────────────────────────
  /** VAT and catering levy back-calculated from the tax-inclusive total. */
  private taxBreakdown(amount: number): { gross: number; vat: number; levy: number } {
    const vatRate = 0.16;
    const levyRate = 0.02;
    const gross = amount;
    return {
      gross,
      vat: +((gross * vatRate) / (1 + vatRate)).toFixed(2),
      levy: +((gross * levyRate) / (1 + levyRate)).toFixed(2),
    };
  }

  /** Kitchen quantities read as "2x", weighed items keep their decimals. */
  private formatKitchenQty(quantity: number): string {
    return Number.isInteger(quantity) ? `${quantity}x` : `${quantity.toFixed(2)}x`;
  }

  private formatDate(d: Date): string {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  private formatTime(d: Date): string {
    let h = d.getHours();
    const min = String(d.getMinutes()).padStart(2, '0');
    const ampm = h >= 12 ? 'pm' : 'am';
    h = h % 12 || 12;
    return `${h}:${min}${ampm}`;
  }

  /** HH:MM:SS am/pm — used in the kitchen ticket PRINT TIME field */
  private formatTimeFull(d: Date): string {
    let h = d.getHours();
    const min = String(d.getMinutes()).padStart(2, '0');
    const sec = String(d.getSeconds()).padStart(2, '0');
    const ampm = h >= 12 ? 'pm' : 'am';
    h = h % 12 || 12;
    return `${h}:${min}:${sec}${ampm}`;
  }

  private escapeHtml(str: string): string {
    return str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }
}
