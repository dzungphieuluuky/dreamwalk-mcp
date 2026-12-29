export const QA_NOW = 1_767_000_000_000;

export interface QaUpstreamRow {
  name: string;
  connected: boolean;
  tools: number;
  pending: number;
  reconnectAttempts: number;
  builtin: boolean;
  status: string;
}

export interface QaToolRow {
  name: string;
  provider: string;
  builtin: boolean;
  calls: number;
  ok: number;
  toolErrors: number;
  rpcErrors: number;
  errorRate: number;
  totalDurationMs: number;
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
  inputChars: number;
  outputChars: number;
  inputTokensEst: number;
  outputTokensEst: number;
}

export interface QaTotals {
  requests: number;
  toolCalls: number;
  errors: number;
  toolErrors: number;
  rpcErrors: number;
  httpErrors: number;
  policyBlocks: number;
  errorRate: number;
  inputChars: number;
  outputChars: number;
  inputTokensEst: number;
  outputTokensEst: number;
  llmOutputTokensEst: number;
  totalTokensEst: number;
  tokensSavedEst: number;
}

export interface QaLatency {
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
  combinedMaxMs: number;
  count: number;
}

export interface QaTtft {
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
  count: number;
  latestMs: number;
  latestTokensPerSec: number;
  latestContextTokens: number;
}

export interface QaInFlightRow {
  token: number;
  id: number | string | null;
  method: string;
  name: string;
  site: string | null;
  adapter: string | null;
  preview: string;
  startedAt: number;
}

export interface QaBucketRow {
  ts: number;
  requests: number;
  toolCalls: number;
  errors: number;
  httpErrors: number;
  latencySumMs: number;
  latencyCount: number;
  inputTokensEst: number;
  outputTokensEst: number;
  llmOutputTokensEst: number;
  tokensSavedEst: number;
  ttftSumMs: number;
  ttftCount: number;
}

export interface QaEventRow {
  ts: number;
  kind: string;
  id: number | string | null;
  method: string;
  name: string;
  provider: string;
  builtin: boolean;
  status: string | number;
  errorCode?: string | null;
  exitCode?: number | null;
  durationMs: number;
  ttfbMs?: number;
  inputChars?: number;
  outputChars?: number;
  inputTokensEst?: number;
  outputTokensEst?: number;
  rawChars?: number;
  deliveredChars?: number;
  tokensSavedEst?: number;
  deliveryMode?: string;
  site: string | null;
  adapter: string | null;
  preview: string;
  reason?: string;
}

export interface QaMetricsSnapshot {
  startedAt: number;
  now: number;
  upstreams: QaUpstreamRow[];
  tools: QaToolRow[];
  totals: QaTotals;
  latency: QaLatency;
  ttft: QaTtft;
  inFlight: QaInFlightRow[];
  buckets: QaBucketRow[];
  events: QaEventRow[];
}

export function createKnownTotalsFixture(): QaMetricsSnapshot {
  return {
    startedAt: QA_NOW - 180_000,
    now: QA_NOW,
    upstreams: [
      {
        name: 'dreamwalk',
        connected: true,
        tools: 4,
        pending: 0,
        reconnectAttempts: 0,
        builtin: true,
        status: 'connected',
      },
      {
        name: 'broken-mcp',
        connected: false,
        tools: 2,
        pending: 0,
        reconnectAttempts: 3,
        builtin: false,
        status: 'disconnected',
      },
    ],
    tools: [
      {
        name: 'sample.fast',
        provider: 'sample',
        builtin: false,
        calls: 12,
        ok: 12,
        toolErrors: 0,
        rpcErrors: 0,
        errorRate: 0,
        totalDurationMs: 540,
        avgMs: 45,
        p50Ms: 40,
        p95Ms: 110,
        p99Ms: 120,
        maxMs: 125,
        inputChars: 900,
        outputChars: 1800,
        inputTokensEst: 300,
        outputTokensEst: 600,
      },
      {
        name: 'sample.flaky',
        provider: 'sample',
        builtin: false,
        calls: 6,
        ok: 4,
        toolErrors: 2,
        rpcErrors: 0,
        errorRate: 2 / 6,
        totalDurationMs: 1920,
        avgMs: 320,
        p50Ms: 280,
        p95Ms: 2400,
        p99Ms: 2500,
        maxMs: 2500,
        inputChars: 540,
        outputChars: 1260,
        inputTokensEst: 180,
        outputTokensEst: 420,
      },
      {
        name: 'sample.tiny',
        provider: 'sample',
        builtin: false,
        calls: 2,
        ok: 1,
        toolErrors: 1,
        rpcErrors: 0,
        errorRate: 0.5,
        totalDurationMs: 180,
        avgMs: 90,
        p50Ms: 85,
        p95Ms: 95,
        p99Ms: 95,
        maxMs: 95,
        inputChars: 180,
        outputChars: 360,
        inputTokensEst: 60,
        outputTokensEst: 120,
      },
    ],
    totals: {
      requests: 20,
      toolCalls: 20,
      errors: 3,
      toolErrors: 3,
      rpcErrors: 0,
      httpErrors: 0,
      policyBlocks: 2,
      errorRate: 3 / 20,
      inputChars: 1620,
      outputChars: 3420,
      inputTokensEst: 540,
      outputTokensEst: 1140,
      llmOutputTokensEst: 320,
      totalTokensEst: 2000,
      tokensSavedEst: 1500,
    },
    latency: {
      avgMs: 132,
      p50Ms: 65,
      p95Ms: 2400,
      p99Ms: 2500,
      maxMs: 2500,
      combinedMaxMs: 2500,
      count: 20,
    },
    ttft: {
      avgMs: 1525,
      p50Ms: 1200,
      p95Ms: 1850,
      maxMs: 1850,
      count: 2,
      latestMs: 1850,
      latestTokensPerSec: 42,
      latestContextTokens: 12450,
    },
    inFlight: [
      {
        token: 99,
        id: 99,
        method: 'tools/call',
        name: 'sample.slow',
        site: 'chatgpt.com',
        adapter: 'ChatGPT',
        preview: '',
        startedAt: QA_NOW - 15_000,
      },
    ],
    // Previous 1m (QA_NOW - 120_000 .. QA_NOW - 61_000): 8 reqs, 0 errors, 400 tokens
    // Current 1m  (QA_NOW - 60_000  .. QA_NOW):          12 reqs, 3 errors, 1600 tokens
    // Session total:                                     20 reqs, 3 errors, 2000 tokens
    buckets: [
      {
        ts: QA_NOW - 110_000,
        requests: 4,
        toolCalls: 4,
        errors: 0,
        httpErrors: 0,
        latencySumMs: 180,
        latencyCount: 4,
        inputTokensEst: 60,
        outputTokensEst: 140,
        llmOutputTokensEst: 0,
        tokensSavedEst: 300,
        ttftSumMs: 0,
        ttftCount: 0,
      },
      {
        ts: QA_NOW - 90_000,
        requests: 4,
        toolCalls: 4,
        errors: 0,
        httpErrors: 0,
        latencySumMs: 180,
        latencyCount: 4,
        inputTokensEst: 60,
        outputTokensEst: 140,
        llmOutputTokensEst: 0,
        tokensSavedEst: 200,
        ttftSumMs: 0,
        ttftCount: 0,
      },
      {
        ts: QA_NOW - 50_000,
        requests: 4,
        toolCalls: 4,
        errors: 0,
        httpErrors: 0,
        latencySumMs: 180,
        latencyCount: 4,
        inputTokensEst: 180,
        outputTokensEst: 320,
        llmOutputTokensEst: 0,
        tokensSavedEst: 400,
        ttftSumMs: 0,
        ttftCount: 0,
      },
      {
        ts: QA_NOW - 30_000,
        requests: 6,
        toolCalls: 6,
        errors: 2,
        httpErrors: 0,
        latencySumMs: 1920,
        latencyCount: 6,
        inputTokensEst: 180,
        outputTokensEst: 420,
        llmOutputTokensEst: 160,
        tokensSavedEst: 300,
        ttftSumMs: 1200,
        ttftCount: 1,
      },
      {
        ts: QA_NOW - 10_000,
        requests: 2,
        toolCalls: 2,
        errors: 1,
        httpErrors: 0,
        latencySumMs: 180,
        latencyCount: 2,
        inputTokensEst: 60,
        outputTokensEst: 120,
        llmOutputTokensEst: 160,
        tokensSavedEst: 300,
        ttftSumMs: 1850,
        ttftCount: 1,
      },
    ],
    events: [
      {
        ts: QA_NOW - 10_000,
        kind: 'policy_block',
        id: null,
        method: 'policy_block',
        name: 'sample.flaky',
        provider: 'ChatGPTAdapter',
        builtin: false,
        status: 'blocked',
        durationMs: 0,
        site: 'chatgpt.com',
        adapter: 'ChatGPTAdapter',
        preview: 'ChatGPTAdapter · chatgpt.com',
        reason: 'rate_limit',
      },
      {
        ts: QA_NOW - 8000,
        kind: 'delivery',
        id: null,
        method: 'delivery',
        name: 'file',
        provider: 'ChatGPTAdapter',
        builtin: false,
        status: 'ok',
        durationMs: 0,
        rawChars: 4500,
        deliveredChars: 0,
        tokensSavedEst: 1500,
        deliveryMode: 'file',
        site: 'chatgpt.com',
        adapter: 'ChatGPTAdapter',
        preview: 'file · 1500t saved · ChatGPTAdapter',
      },
      {
        ts: QA_NOW - 6000,
        kind: 'tool',
        id: 17,
        method: 'tools/call',
        name: 'sample.flaky',
        provider: 'sample',
        builtin: false,
        status: 'tool_error',
        errorCode: 'TOOL_ERROR',
        exitCode: 1,
        durationMs: 2400,
        inputChars: 90,
        outputChars: 210,
        inputTokensEst: 30,
        outputTokensEst: 70,
        site: 'chatgpt.com',
        adapter: 'ChatGPTAdapter',
        preview: '',
        reason: 'TOOL_ERROR',
      },
      {
        ts: QA_NOW - 4000,
        kind: 'tool',
        id: 18,
        method: 'tools/call',
        name: 'sample.fast',
        provider: 'sample',
        builtin: false,
        status: 'ok',
        errorCode: null,
        exitCode: null,
        durationMs: 45,
        inputChars: 75,
        outputChars: 150,
        inputTokensEst: 25,
        outputTokensEst: 50,
        site: 'chatgpt.com',
        adapter: 'ChatGPTAdapter',
        preview: '',
      },
      {
        ts: QA_NOW - 2000,
        kind: 'llm_turn',
        id: null,
        method: 'llm_turn',
        name: 'ChatGPTAdapter',
        provider: 'ChatGPTAdapter',
        builtin: false,
        status: 'ok',
        durationMs: 1850,
        ttfbMs: 1850,
        outputTokensEst: 160,
        site: 'chatgpt.com',
        adapter: 'ChatGPTAdapter',
        preview: 'ChatGPTAdapter · chatgpt.com',
      },
    ],
  };
}

export const EXPECTED_QA_ANSWERS = {
  totalCalls: 20,
  kpis: {
    requests: '20',
    errors: '3',
    errorRate: '15.0%',
    totalTokens: '2k',
    tokensSaved: '1.5k',
    avgLatency: '132 ms',
    p95Latency: '2.4 s',
    ttftLatest: '1.85 s',
    contextTokens: '12.4k',
  },
  windows: {
    '1m': {
      current: {
        requests: 12,
        errors: 3,
        inputTokensEst: 420,
        outputTokensEst: 860,
        llmOutputTokensEst: 320,
        totalTokensEst: 1600,
      },
      previous: {
        requests: 8,
        errors: 0,
        inputTokensEst: 120,
        outputTokensEst: 280,
        llmOutputTokensEst: 0,
        totalTokensEst: 400,
      },
    },
    '5m': {
      current: {
        requests: 20,
        errors: 3,
        inputTokensEst: 540,
        outputTokensEst: 1140,
        llmOutputTokensEst: 320,
        totalTokensEst: 2000,
      },
      previous: {
        requests: 0,
        errors: 0,
        inputTokensEst: 0,
        outputTokensEst: 0,
        llmOutputTokensEst: 0,
        totalTokensEst: 0,
      },
    },
    session: {
      current: {
        requests: 20,
        errors: 3,
        inputTokensEst: 540,
        outputTokensEst: 1140,
        llmOutputTokensEst: 320,
        totalTokensEst: 2000,
      },
    },
  },
  problems: [
    {
      id: 'upstream-disconnected:broken-mcp',
      severity: 'error',
      subject: 'broken-mcp',
    },
    {
      id: 'global-error-rate',
      severity: 'error',
      filterType: 'errors',
    },
    {
      id: 'tool-error-rate:sample.flaky',
      severity: 'error',
      filterType: 'tool',
      filterValue: 'sample.flaky',
    },
    {
      id: 'tool-slow-p95:sample.flaky',
      severity: 'warn',
      filterType: 'tool',
      filterValue: 'sample.flaky',
    },
    {
      id: 'slow-ttft',
      severity: 'warn',
      filterType: 'llm',
    },
    {
      id: 'stalled-inflight:sample.slow',
      severity: 'warn',
      subject: 'sample.slow',
    },
  ],
  notFlagged: ['dreamwalk', 'sample.fast', 'sample.tiny'],
  toolShares: {
    'sample.fast': { shareOfTotal: 12 / 20, barRatio: 1 },
    'sample.flaky': { shareOfTotal: 6 / 20, barRatio: 6 / 12 },
    'sample.tiny': { shareOfTotal: 2 / 20, barRatio: 2 / 12 },
  },
  combinedMaxLatencyMs: 2500,
  dedupedLlmPreview: 'chatgpt.com',
} as const;
