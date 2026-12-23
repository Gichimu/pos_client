import { Injectable } from '@angular/core';
import { environment } from '../../../environments/environment';

export type PrintTarget = 'counter' | 'kitchen';

export interface PrintAgentDocument {
  title: string;
  html: string;
}

const DEFAULT_AGENT_URL = 'http://127.0.0.1:9101';
const PROBE_TIMEOUT_MS = 1_500;
const PRINT_TIMEOUT_MS = 45_000;
const AVAILABILITY_TTL_MS = 30_000;

/**
 * Talks to the print agent running on the till, which is the only way to send a job to a
 * named printer — a browser will always open its dialog on the default printer.
 *
 * Every call fails soft: if the agent is missing or stops answering, callers fall back to
 * the browser print dialogs so the POS keeps working on a machine without it.
 */
@Injectable({ providedIn: 'root' })
export class PrintAgentService {
  private readonly baseUrl = (environment.printAgentUrl ?? DEFAULT_AGENT_URL).replace(/\/+$/, '');
  private available = false;
  private availableUntil = 0;
  private reportedFailure: string | null = null;

  /** Cheap, cached reachability check so a sale doesn't pay a failed request every time. */
  async isAvailable(): Promise<boolean> {
    if (Date.now() < this.availableUntil) return this.available;

    try {
      const response = await this.request('/health', { method: 'GET' }, PROBE_TIMEOUT_MS);
      this.available = response.ok;
      if (response.ok) {
        this.reportedFailure = null;
      } else {
        this.report(
          `agent at ${this.baseUrl} answered HTTP ${response.status}` +
            (response.status === 403
              ? ` - ${window.location.origin} is not in its appOrigins`
              : ''),
        );
      }
    } catch (error) {
      this.available = false;
      this.report(`no agent answering at ${this.baseUrl} (${describeError(error)})`);
    }

    this.availableUntil = Date.now() + AVAILABILITY_TTL_MS;
    return this.available;
  }

  /**
   * A silent fallback once cost a day of "the kitchen printer still prints the receipt",
   * so every degradation is announced once in the console with the reason.
   */
  private report(reason: string): void {
    if (this.reportedFailure === reason) return;
    this.reportedFailure = reason;
    console.warn(
      `[print-agent] ${reason}. Receipts will use the browser print dialog, so every job ` +
        `lands on whichever printer that dialog defaults to. Check that the agent is running ` +
        `and that ${window.location.origin} is listed in its appOrigins.`,
    );
  }

  /** Sends one job to one printer. Resolves false when the agent could not print. */
  async print(target: PrintTarget, documents: PrintAgentDocument[]): Promise<boolean> {
    if (!documents.length) return true;

    try {
      const response = await this.request(
        '/print',
        { method: 'POST', body: JSON.stringify({ target, documents }) },
        PRINT_TIMEOUT_MS,
      );

      if (response.ok) {
        this.reportedFailure = null;
        return true;
      }

      this.report(`the ${target} job was rejected: ${await this.errorDetail(response)}`);
      return false;
    } catch (error) {
      this.markUnavailable();
      this.report(`no agent answering at ${this.baseUrl} (${describeError(error)})`);
      return false;
    }
  }

  /**
   * Whatever went wrong last, in words a cashier can act on. Null once printing works
   * again, so a recovered agent stops being reported as broken.
   */
  get failureReason(): string | null {
    return this.reportedFailure;
  }

  /** The agent returns `{ ok: false, error }`; fall back to the status if it is not JSON. */
  private async errorDetail(response: Response): Promise<string> {
    try {
      const body = (await response.json()) as { error?: string };
      return body.error ?? `HTTP ${response.status}`;
    } catch {
      return `HTTP ${response.status}`;
    }
  }

  /** Windows print queue names installed on the till, for the one-time setup. */
  async listPrinters(): Promise<string[]> {
    try {
      const response = await this.request('/printers', { method: 'GET' }, PROBE_TIMEOUT_MS);
      if (!response.ok) return [];
      const body = (await response.json()) as { printers?: string[] };
      return body.printers ?? [];
    } catch {
      return [];
    }
  }

  private markUnavailable(): void {
    this.available = false;
    this.availableUntil = 0;
  }

  private async request(
    path: string,
    init: RequestInit,
    timeoutMs: number,
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      return await fetch(`${this.baseUrl}${path}`, {
        ...init,
        signal: controller.signal,
        headers: { 'content-type': 'application/json', ...this.tokenHeaders() },
      });
    } finally {
      clearTimeout(timer);
    }
  }

  private tokenHeaders(): Record<string, string> {
    const token = environment.printAgentToken;
    return token ? { 'x-print-token': token } : {};
  }
}

/**
 * `fetch` rejects with a bare TypeError when the connection is refused or the browser
 * blocks it, which reads as "Failed to fetch" and tells nobody anything. Say what it means.
 */
function describeError(error: unknown): string {
  if (error instanceof Error) {
    return error.name === 'TypeError'
      ? `blocked or refused: ${error.message}`
      : `${error.name}: ${error.message}`;
  }
  return String(error);
}
