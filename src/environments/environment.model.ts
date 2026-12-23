export interface Environment {
  production: boolean;
  apiUrl: string;
  storeName: string;
  storePhone: string;
  tillNumber: string;
  /**
   * Local print agent running on the till. When it is reachable, receipts and kitchen
   * tickets go straight to their own printers instead of opening print dialogs.
   * See print-agent/README.md.
   */
  printAgentUrl?: string;
  /** Optional shared secret, must match `token` in the agent config. */
  printAgentToken?: string;
}
