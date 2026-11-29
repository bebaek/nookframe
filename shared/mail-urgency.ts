export type UrgencyReason = 'schedule-change' | 'time-sensitive-deadline';

export const urgencyReasons: Record<UrgencyReason, string> = {
  'schedule-change': 'Subject suggests a near-term appointment, meeting, or travel change.',
  'time-sensitive-deadline': 'Subject suggests a deadline today for a consequential task.',
};

export interface UrgencyItem {
  thread: string;
  subject: string;
  timestamp: number;
  reason: UrgencyReason;
}

export interface UrgencyAccount {
  id: string;
  alias: string;
  polling: boolean;
  enabled: boolean;
  ready: boolean;
  checkedAt: number | null;
  limited: boolean;
  items: UrgencyItem[];
}
