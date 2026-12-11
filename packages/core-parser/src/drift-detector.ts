import { parseTurnCalls } from './xml-stream-parser';

export class DriftDetector {
  private reminder = false;
  observeFinal(text: string) {
    const calls = parseTurnCalls(text);
    this.reminder ||= calls.some(call => call.status !== 'complete') ||
      /"type"\s*:\s*"function_call_start"/.test(text) ||
      (/<mcp_call\b/.test(text) && !calls.length && !/^`{3,}|^~{3,}/m.test(text));
  }
  nextResult(text: string) {
    if (!this.reminder) return text;
    this.reminder = false;
    return 'Format reminder: use an unfenced <mcp_call> with one JSON object in <args>.\n' + text;
  }
}
