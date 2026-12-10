export type CallIdentity = `${string}:${number}:${string}`;

export type CallStatus =
  | 'streaming'
  | 'ready'
  | 'awaiting_approval'
  | 'queued'
  | 'running'
  | 'settled_ok'
  | 'settled_tool_error'
  | 'settled_protocol_error'
  | 'cancelled';

export interface ToolCallRecord {
  id: CallIdentity;
  turnId: string;
  callIndexInTurn: number;
  toolName: string;
  args: Record<string, unknown>;
  status: CallStatus;
  insertedInComposer: boolean;
}

export interface TurnState {
  turnId: string;
  isHistorical: boolean;
  isStreaming: boolean;
  quiescenceConfirmed: boolean;
  userInterrupted: boolean;
  calls: Map<CallIdentity, ToolCallRecord>;
  submitState: 'idle' | 'delaying' | 'submitted' | 'aborted_to_manual';
}
