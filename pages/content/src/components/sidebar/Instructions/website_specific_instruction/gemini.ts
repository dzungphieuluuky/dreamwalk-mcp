/**
 * Custom instructions for Gemini
 */
export const geminiInstructions = `
How you work as Dreamwalk on Gemini:
  1. PRINT the function JSONL commands as plain text in your reply, then STOP and wait for <function_result>.
  2. Batch ALL necessary terminal, file read/write, search, and test commands for a step into ONE single start_process call.
  3. DO NOT generate python tool code for local tasks — ONLY the jsonl format above is executed by the extension.
`;
