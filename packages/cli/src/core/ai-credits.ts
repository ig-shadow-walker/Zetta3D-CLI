/**
 * What people see of the AI balance. The API counts it in AI tokens, and so does `--json`; 15,000 of them are one AI
 * credit, the same figure as on zetta3d.ai.
 */
export const AI_TOKENS_PER_CREDIT = 15_000

/** "2,100", "4.4" under ten, and never "0" for something that is there. */
export function aiCredits(tokens: number): string {
  if (tokens <= 0) return '0'
  const credits = tokens / AI_TOKENS_PER_CREDIT
  const tenths = Math.max(1, Math.round(credits * 10)) / 10
  return (tenths < 10 ? tenths : Math.round(credits)).toLocaleString('en')
}
