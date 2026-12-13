/**
 * Per-result suffix trailer for auto-attach deliveries.
 *
 * The confirmation text is submitted with the attachment, so text appended
 * here lands closest to the model's next generation (recency zone) on every
 * turn — the one-line call template rides along instead of only living in
 * the turn-1 manifest (lost-in-the-middle). A diagnosed format failure, when
 * the renderer detected one, is inserted between confirmation and trailer.
 *
 * Canonical call format is antml raw-text parameters (Anthropic's own
 * tool-use convention): string values are literal text — no JSON escaping
 * layer to trap quotes/newlines/backslashes. JSON only for object/array
 * parameter values, marked type="json".
 */
export const RESULT_TRAILER =
  'Next: answer from the result above, or write one antml block as plain text ' +
  'to call the next tool — <function_calls><invoke name="NAME" call_id="1">' +
  '<parameter name="key">value</parameter></invoke></function_calls> — ' +
  'writing the block IS the action; do not fabricate a <function_result>.';

export function withResultTrailer(confirmation: string, diagnosis?: string): string {
  const diagnosed = diagnosis?.trim();
  return [confirmation, diagnosed || null, RESULT_TRAILER].filter(Boolean).join('\n');
}
