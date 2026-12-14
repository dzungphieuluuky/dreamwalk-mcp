export type RiskTier = 'read' | 'write' | 'destructive';
export type StepStatus =
  | 'pending'
  | 'running'
  | 'awaiting_approval'
  | 'completed'
  | 'denied'
  | 'failed';

export type ServerMsg =
  | { type: 'catalog'; prompt: string; raw_tokens_est: number; compiled_tokens_est: number }
  | {
      type: 'step_state';
      run_id: string;
      step_id: string;
      op: string;
      tier: RiskTier;
      status: StepStatus;
      args_preview?: unknown;
      error?: string;
    }
  | {
      type: 'run_complete';
      run_id: string;
      compact_result: string;
      handles: string[];
      elapsed_ms: number;
    }
  | { type: 'handle_content'; handle: string; content: string; total_bytes: number; offset: number }
  | { type: 'error'; run_id?: string; message: string };

export type RawParseResult =
  | { Ok: Record<string, unknown> }
  | { Err: { line: number; message: string; raw: string } };

export type ParsedBlock =
  | { Streaming: { raw: string } }
  | { Complete: RawParseResult };

export interface WasmApi {
  parse_markdown_blocks(md: string): ParsedBlock[];
  parse_raw_block(rawJson: string): RawParseResult;
  estimate_tokens(text: string): number;
}
