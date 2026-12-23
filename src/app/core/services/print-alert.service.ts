import { inject, Injectable } from '@angular/core';
import { MatSnackBar } from '@angular/material/snack-bar';

/** Repeated failures inside this window are not re-announced, so a busy till is not buried. */
const REPEAT_WINDOW_MS = 30_000;
/** Long enough to read a short reason, short enough not to cover the next sale's controls. */
const VISIBLE_FOR_MS = 15_000;

/**
 * Reports printing problems where the cashier can actually see them.
 *
 * Printing fails soft by design: if the agent is missing or refuses, the sale still
 * completes through the browser print dialog. That made every failure invisible - a till
 * printed all of its tickets on one printer for a day without a single signal on screen,
 * because the only trace was a console warning nobody opens during service.
 */
@Injectable({ providedIn: 'root' })
export class PrintAlertService {
  private readonly snackBar = inject(MatSnackBar);
  private readonly lastShownAt = new Map<string, number>();

  /** The agent could not be reached, so both jobs are going to the print dialogs. */
  agentUnavailable(reason: string | null): void {
    this.show(
      'agent-unavailable',
      'Print agent unreachable - receipts and the kitchen ticket will open print dialogs, ' +
        'so all of them print on one printer.',
      reason,
    );
  }

  /** The counter slips printed but the kitchen ticket did not. */
  kitchenTicketFailed(reason: string | null): void {
    this.show(
      'kitchen-failed',
      'The kitchen ticket did not print. The counter copies were sent.',
      reason,
    );
  }

  private show(key: string, message: string, reason: string | null): void {
    const now = Date.now();
    const lastShownAt = this.lastShownAt.get(key) ?? 0;
    const text = reason ? `${message} (${reason})` : message;

    console.warn(`[print] ${text}`);
    if (now - lastShownAt < REPEAT_WINDOW_MS) return;

    this.lastShownAt.set(key, now);
    this.snackBar.open(text, 'Dismiss', {
      duration: VISIBLE_FOR_MS,
      horizontalPosition: 'center',
      verticalPosition: 'bottom',
      politeness: 'assertive',
    });
  }
}
