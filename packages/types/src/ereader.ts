export const EREADER_SESSION_DAYS_OPTIONS = [30, 90, 180, 365] as const;
export type EreaderSessionDays = (typeof EREADER_SESSION_DAYS_OPTIONS)[number];
export const DEFAULT_EREADER_SESSION_DAYS: EreaderSessionDays = 90;

export interface EreaderSettings {
  enabled: boolean;
  autoRedirect: boolean;
  sessionDays: EreaderSessionDays;
  kindleUrl: string;
  koboUrl: string;
  pairUrl: string;
}

export interface UpdateEreaderSettingsRequest {
  enabled?: boolean;
  autoRedirect?: boolean;
  sessionDays?: EreaderSessionDays;
}

export type EreaderPairingStatus = "pending" | "approved" | "denied";

export interface EreaderPairingLookupResponse {
  code: string;
  status: EreaderPairingStatus;
  expiresAt: string;
  suggestedName: string;
  userAgentHint: string | null;
}

export interface EreaderDeviceSummary {
  id: number;
  userId: number;
  username?: string;
  name: string;
  userAgentHint: string | null;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string;
}
