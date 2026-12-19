export const RESULT_TRAILER =
  'Next, answer from the result or write one fenced jsonl call. Use function_call_start and function_call_end with matching integer call_id. ' +
  'For Bash, send timeout_ms as a numeric parameter, then {"type":"parameter_start","key":"command","delimiter":"END_COMMAND_2"} ' +
  'on its own line, the raw script on following lines, then the unique delimiter alone. Stop and wait for <function_result>.';

export function withResultTrailer(confirmation: string, diagnosis?: string): string {
  const diagnosed = diagnosis?.trim();
  return [confirmation, diagnosed || null, RESULT_TRAILER].filter(Boolean).join('\n');
}
