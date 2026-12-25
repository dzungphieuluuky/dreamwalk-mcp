export const RESULT_TRAILER = 'Answer from the result or make the next tool call.';

export const ATTACHMENT_PROMPTS = [
  'Search the attached files for details relevant to my original request. Answer or make the next necessary tool call.',
  'Search the attached files for evidence that answers my question. Give the answer or call the next tool you need.',
  'Search the attached tool results for clues to my question. Use them to answer or make the next required tool call.',
  'Search the attachments for what you need to answer my original question. Call another tool only if necessary.',
  'Search the attached results for facts that address my request. Answer directly or call another tool if needed.',
];

let previousPrompt: string | undefined;

function nextPrompt() {
  const choices = ATTACHMENT_PROMPTS.filter(prompt => prompt !== previousPrompt);
  previousPrompt = choices[Math.floor(Math.random() * choices.length)]!;
  return previousPrompt;
}

export function attachmentReceipt(fileName: string, isError = false, diagnosis?: string, includePrompt = true) {
  const line = isError ? `Review the tool error in ${fileName}.` : fileName;
  return [includePrompt && nextPrompt(), line, diagnosis?.trim()].filter(Boolean).join('\n');
}

export function withResultTrailer(confirmation: string, diagnosis?: string): string {
  const diagnosed = diagnosis?.trim();
  return [confirmation, diagnosed || null, RESULT_TRAILER].filter(Boolean).join('\n');
}
