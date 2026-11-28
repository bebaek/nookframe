export interface OpenAIQuotaWindow {
  kind: 'Primary' | 'Secondary';
  remainingPercent: number;
  durationSeconds?: number;
  resetsAt?: number;
}

export type OpenAIQuota =
  | { status: 'ok'; checkedAt: number; windows: OpenAIQuotaWindow[] }
  | { status: 'sign-in-required' | 'rate-limited' | 'unavailable' };
