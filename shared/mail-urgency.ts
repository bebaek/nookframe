export interface UrgencyItem {
  id: string;
  subject: string;
  folderId?: string;
  priority?: 'deadline' | 'incident';
  actionUntil?: number;
}

export interface MailReviewPreview {
  messages: { subject: string; from?: string; date?: string; text: string }[];
  truncated: boolean;
}

export interface UrgencyAccount {
  provider: 'gmail' | 'zoho';
  id: string;
  alias: string;
  polling: boolean;
  checkedAt: number | null;
  reviewed: number | null;
  error: boolean;
  limited: boolean;
  items: UrgencyItem[];
}

export interface UrgencyReview {
  enabled: boolean;
  accounts: UrgencyAccount[];
}
