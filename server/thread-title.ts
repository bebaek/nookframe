export function threadTitle(input: unknown): string {
  if (typeof input !== 'string' || /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(input)) throw new Error('Expected a single-line title');
  const title = input.trim().replace(/\s+/gu, ' ');
  if (!title || title.length > 100) throw new Error('Expected a title of 1–100 characters');
  return title;
}
