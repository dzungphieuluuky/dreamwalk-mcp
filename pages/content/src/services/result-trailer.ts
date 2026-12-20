export const RESULT_TRAILER = 'Answer from the result or make the next tool call.';

export function withResultTrailer(confirmation: string, diagnosis?: string): string {
  const diagnosed = diagnosis?.trim();
  return [confirmation, diagnosed || null, RESULT_TRAILER].filter(Boolean).join('\n');
}
