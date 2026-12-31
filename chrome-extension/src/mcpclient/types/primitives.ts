export interface ToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
  [key: string]: unknown;
}

export type PrimitiveType = 'resource' | 'tool' | 'prompt';

export interface PrimitiveValue {
  name: string;
  description?: string;
  annotations?: ToolAnnotations;
  uri?: string;
  inputSchema?: any;
  input_schema?: any; // snake_case variant for compatibility
  outputSchema?: Record<string, unknown>;
  output_schema?: Record<string, unknown>;
  arguments?: any[];
  schema?: string; // JSON string representation for legacy compatibility
}

export interface Primitive {
  type: PrimitiveType;
  value: PrimitiveValue;
}

export interface NormalizedTool {
  name: string;
  providerId?: string;
  promptEager?: boolean;
  description: string;
  annotations?: ToolAnnotations;
  input_schema: any;
  outputSchema?: Record<string, unknown>;
  schema: string;
  uri?: string;
  arguments?: any[];
}

export interface ToolCallRequest {
  name: string;
  arguments: Record<string, any>;
}

export interface ToolCallResult {
  content: any[];
  isError?: boolean;
}

export type DiscoveryCategoryStatus = 'ok' | 'unsupported' | 'failed';

export interface DiscoveryStatus {
  tools: DiscoveryCategoryStatus;
  resources: DiscoveryCategoryStatus;
  prompts: DiscoveryCategoryStatus;
  warnings?: string[];
}

export interface PrimitivesResponse {
  tools: NormalizedTool[];
  resources: any[];
  prompts: any[];
  discoveryStatus?: DiscoveryStatus;
  timestamp: number;
}
