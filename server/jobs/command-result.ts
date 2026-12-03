// A command may emit one small JSON object on stdout when explicitly configured.
// No free-form messages, account identifiers, mail contents, or paths are needed.
export interface CommandResult { outcome: string }
export const MAX_RESULT_BYTES = 1024;
export function parseCommandResult(stdout: string): CommandResult | null {
  if (Buffer.byteLength(stdout) > MAX_RESULT_BYTES) return null;
  try {
    const value = JSON.parse(stdout);
    if (value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 1 &&
      typeof value.outcome === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(value.outcome)) return { outcome: value.outcome };
  } catch { /* Invalid output is reported without persisting it as a receipt. */ }
  return null;
}
