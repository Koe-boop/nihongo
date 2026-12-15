/**
 * Provider boundary for account verification and password recovery.
 *
 * The default implementation is intentionally unavailable: the application
 * does not currently have a configured, verified email delivery provider.
 */
export type AccountEmailPurpose = "verification" | "password-recovery";

export interface AccountEmailMessage {
  recipient: string;
  purpose: AccountEmailPurpose;
  actionUrl: string;
}

export interface AccountEmailDelivery {
  isConfigured(): boolean;
  send(message: AccountEmailMessage): Promise<{ sent: boolean }>;
}

export const unavailableAccountEmailDelivery: AccountEmailDelivery = Object.freeze({
  isConfigured: () => false,
  send: async (_message: AccountEmailMessage) => ({ sent: false }),
});
