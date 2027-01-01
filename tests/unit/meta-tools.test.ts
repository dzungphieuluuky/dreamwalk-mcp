import { beforeEach, describe, expect, it, vi } from 'vitest';

import { formatToolSignature, rankTools, runMetaTool } from '../../pages/content/src/core/metaTools';
import { resultArtifacts } from '../../pages/content/src/services/result-artifacts';

describe('get_tool_result_range', () => {
  const text = Array.from({ length: 300 }, (_, i) => `row ${i + 1}`).join('\n');

  it('returns the requested range of a stored result', () => {
    resultArtifacts.clear();
    resultArtifacts.register('104', 'mcp-104.md', text);
    const out = runMetaTool('get_tool_result_range', { call_id: '104', start_line: 10, end_line: 12 });
    expect(out.content[0].text).toContain('lines 10-12 of 300');
    expect(out.content[0].text).toContain('row 10');
    expect(out.content[0].text).toContain('start_line=13');
    resultArtifacts.clear();
  });

  it('reports unknown call_ids instead of fetching', () => {
    resultArtifacts.clear();
    const out = runMetaTool('get_tool_result_range', { call_id: 'nope' });
    expect(out.isError).toBe(true);
    expect(out.content[0].text).toContain('No stored result for call_id "nope"');
  });

  it('reports the actual 10-result retention cap for unknown call_ids', () => {
    resultArtifacts.clear();
    const out = runMetaTool('get_tool_result_range', { call_id: 'nope' });
    expect(out.isError).toBe(true);
    expect(out.content[0].text).toContain('Only the last 10 truncated results of this chat are kept.');
    expect(out.content[0].text).not.toContain('32');
  });

  it('includes exact next start_line and clamped end_line in the More below hint', () => {
    resultArtifacts.clear();
    resultArtifacts.register('104', 'mcp-104.md', text);
    const mid = runMetaTool('get_tool_result_range', { call_id: '104', start_line: 10, end_line: 12 });
    expect(mid.content[0].text).toContain(
      'More below: call get_tool_result_range(call_id="104", start_line=13, end_line=212).',
    );
    const nearEnd = runMetaTool('get_tool_result_range', { call_id: '104', start_line: 250, end_line: 280 });
    expect(nearEnd.content[0].text).toContain(
      'More below: call get_tool_result_range(call_id="104", start_line=281, end_line=300).',
    );
    resultArtifacts.clear();
  });
});

const fakeTools = [
  {
    name: 'jira_create_issue',
    description: 'Create a Jira issue ticket in a project',
    input_schema: {
      type: 'object',
      required: ['summary'],
      properties: {
        summary: { type: 'string', description: 'Issue title' },
        project: { type: 'string' },
        labels: { type: 'array', items: { type: 'string' } },
      },
    },
  },
  {
    name: 'ashby_create_candidate',
    description: 'Create a candidate application for a job',
    input_schema: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } },
  },
  {
    name: 'github_create_pull_request',
    description: 'Open a pull request from a branch',
    input_schema: {
      type: 'object',
      required: ['title', 'head'],
      properties: { title: { type: 'string' }, head: { type: 'string' }, base: { type: 'string' } },
    },
  },
  {
    name: 'read_file',
    description: 'Read a file from disk',
    input_schema: {
      type: 'object',
      required: ['path'],
      properties: { path: { type: 'string', description: 'Absolute path' } },
    },
  },
];

let mockAppState: {
  availableTools: Array<{
    name: string;
    description?: string;
    input_schema?: unknown;
    serverName?: string;
    server?: string;
  }>;
  isToolEnabled?: (name: string) => boolean;
  isLoadingEnablement?: boolean;
} = { availableTools: fakeTools };

vi.mock('../../pages/content/src/stores/appState', () => ({
  useAppState: { getState: () => mockAppState },
}));

describe('rankTools', () => {
  it('ranks the rare term over the common verb (IDF trap)', () => {
    const hits = rankTools(fakeTools, 'create jira ticket');
    expect(hits[0]?.tool.name).toBe('jira_create_issue');
  });

  it('matches multi-word queries the old substring search missed', () => {
    const hits = rankTools(fakeTools, 'create pull request');
    expect(hits[0]?.tool.name).toBe('github_create_pull_request');
  });

  it('finds tools by parameter names', () => {
    const hits = rankTools(fakeTools, 'path');
    expect(hits[0]?.tool.name).toBe('read_file');
  });
});

describe('formatToolSignature', () => {
  it('renders required, types, arrays and descriptions compactly', () => {
    expect(formatToolSignature(fakeTools[0])).toBe(
      'jira_create_issue(summary: string* — Issue title, project: string?, labels: string[]?)',
    );
  });

  it('resolves inputSchema, input_schema, and stringified schema fields and handles zero params', () => {
    const empty = formatToolSignature({ name: 'ping', inputSchema: { type: 'object', properties: {} } });
    expect(empty).toBe('ping(no params)');
    expect(
      formatToolSignature({ name: 'very_long_tool_name', input_schema: { type: 'object' } }, { maxChars: 12 }),
    ).toHaveLength(12);

    const fromInputSchema = formatToolSignature({
      name: 'fs.stat',
      inputSchema: { type: 'object', required: ['path'], properties: { path: { type: 'string' } } },
    });
    expect(fromInputSchema).toBe('fs.stat(path: string*)');

    const fromJsonString = formatToolSignature({
      name: 'fs.rm',
      schema: JSON.stringify({ type: 'object', required: ['path'], properties: { path: { type: 'string' } } }),
    } as never);
    expect(fromJsonString).toBe('fs.rm(path: string*)');
  });

  it('renders enum, bounds, default, union/nullable, anyOf/oneOf, and bounded nested objects', () => {
    const sig = formatToolSignature(
      {
        name: 'items.query',
        input_schema: {
          type: 'object',
          required: ['mode', 'limit'],
          properties: {
            mode: {
              type: 'string',
              enum: ['a', 'b', 'c', 'd', 'e', 'f'],
              default: 'a',
              description: 'Mode\nline two',
            },
            limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
            minOnly: { type: 'number', minimum: 5 },
            maxOnly: { type: 'number', maximum: 10 },
            code: { type: 'string', minLength: 2, maxLength: 8 },
            prefix: { type: 'string', minLength: 1 },
            suffix: { type: 'string', maxLength: 4 },
            tags: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 5 },
            minTags: { type: 'array', items: { type: 'string' }, minItems: 2 },
            maxTags: { type: 'array', items: { type: 'string' }, maxItems: 3 },
            cursor: { type: ['string', 'null'], default: 'x'.repeat(30) },
            filter: {
              anyOf: [
                { type: 'string' },
                { type: 'number' },
                { type: 'boolean' },
                { type: 'null' },
                { type: 'object' },
              ],
            },
            nested: {
              type: 'object',
              required: ['id'],
              properties: {
                id: { type: 'string' },
                raw: {},
                deep: {
                  type: 'object',
                  properties: {
                    leaf: { type: 'object', properties: { x: { type: 'number' } } },
                  },
                },
              },
            },
          },
        },
      },
      { maxChars: 1200 },
    );

    expect(sig).toContain('mode: string* (a|b|c|d|e…)');
    expect(sig).toContain('="a"');
    expect(sig).toContain(' — Mode line two');
    expect(sig).toContain('limit: integer*');
    expect(sig).toContain('[1..100]');
    expect(sig).toContain('=20');
    expect(sig).toContain('[>=5]');
    expect(sig).toContain('[<=10]');
    expect(sig).toContain('[len 2..8]');
    expect(sig).toContain('[len >=1]');
    expect(sig).toContain('[len <=4]');
    expect(sig).toContain('[items 1..5]');
    expect(sig).toContain('[items >=2]');
    expect(sig).toContain('[items <=3]');
    expect(sig).toContain('cursor: string|null?');
    expect(sig).not.toContain('x'.repeat(30));
    expect(sig).toContain('filter: string|number|boolean|null|…?');
    expect(sig).toContain('id*: string');
    expect(sig).not.toContain('raw: any');
    expect(sig).toContain('raw');
    expect(sig).toContain('deep: object');
    expect(sig).not.toContain('leaf');
    // Ordering check on mode: key: type* (enum)="default" — desc
    const modeIdx = sig.indexOf('mode: string*');
    expect(sig.indexOf('(a|b|c|d|e…)', modeIdx)).toBeLessThan(sig.indexOf('="a"', modeIdx));
    expect(sig.indexOf('="a"', modeIdx)).toBeLessThan(sig.indexOf(' — Mode line two', modeIdx));
  });

  it('applies the Codex compaction ladder (desc -> flatten objects -> drop constraints -> names -> hard cap)', () => {
    const complexTool = {
      name: 'ci.run',
      input_schema: {
        type: 'object',
        required: ['target'],
        properties: {
          target: { type: 'string', enum: ['unit', 'e2e'], description: 'Target suite to execute now' },
          config: {
            type: 'object',
            required: ['env'],
            properties: {
              env: { type: 'string' },
              retries: { type: 'integer' },
            },
          },
          matrix: {
            type: 'array',
            items: {
              type: 'object',
              properties: { os: { type: 'string' }, node: { type: 'string' } },
            },
          },
        },
      },
    };

    const full = formatToolSignature(complexTool, { maxChars: 600 });
    expect(full).toContain(' — Target suite to execute now');
    expect(full).toContain('object{env*: string, retries: integer}');

    // Tier 1: drop descriptions while keeping nested object shape & enum
    const tier1 = formatToolSignature(complexTool, { maxChars: full.length - 1 });
    expect(tier1.length).toBeLessThanOrEqual(full.length - 1);
    expect(tier1).not.toContain('Target suite');
    expect(tier1).toContain('(unit|e2e)');
    expect(tier1).toContain('object{');

    // Tier 2: flatten deep objects while keeping top-level enum
    const tier2 = formatToolSignature(complexTool, { maxChars: tier1.length - 1 });
    expect(tier2.length).toBeLessThanOrEqual(tier1.length - 1);
    expect(tier2).toContain('config: object?');
    expect(tier2).toContain('matrix: object[]?');
    expect(tier2).toContain('(unit|e2e)');
    expect(tier2).not.toContain('object{');

    // Tier 3: drop constraints (keep top-level types + */?)
    const tier3 = formatToolSignature(complexTool, { maxChars: tier2.length - 1 });
    expect(tier3.length).toBeLessThanOrEqual(tier2.length - 1);
    expect(tier3).toBe('ci.run(target: string*, config: object?, matrix: object[]?)');

    // Tier 4: top-level names only
    const tier4 = formatToolSignature(complexTool, { maxChars: tier3.length - 1 });
    expect(tier4.length).toBeLessThanOrEqual(tier3.length - 1);
    expect(tier4).toBe('ci.run(target*, config?, matrix?)');

    // Hard cap fallback: greedy packing + … +N more)
    const capped = formatToolSignature(complexTool, { maxChars: 24 });
    expect(capped.length).toBeLessThanOrEqual(24);
    expect(capped).toContain('ci.run(');
    expect(capped).toMatch(/… \+\d+ more\)$/);
  });
});

describe('runMetaTool tool_lookup prefetch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAppState = { availableTools: fakeTools };
  });

  it('returns ranked hits with top signatures in one turn', () => {
    const out = runMetaTool('tool_lookup', { query: 'read file' });
    const text = out.content[0].text;
    expect(text).toContain('Top matches for "read file" (ranked):');
    expect(text).toContain('- read_file — Read a file from disk');
    expect(text).toContain('- read_file(path: string* — Absolute path)');
  });

  it('renders get_tool_schema compactly (parseable, no pretty indent)', () => {
    const out = runMetaTool('get_tool_schema', { name: 'jira_create_issue' });
    const text = out.content[0].text;
    expect(text).not.toContain('\n  "');
    expect(JSON.parse(text)[0].name).toBe('jira_create_issue');
  });

  it('filters out disabled tools in tool_lookup and get_tool_schema when enablement is loaded', () => {
    mockAppState = {
      availableTools: fakeTools,
      isLoadingEnablement: false,
      isToolEnabled: (name: string) => name !== 'jira_create_issue' && name !== 'read_file',
    };

    const lookup = runMetaTool('tool_lookup', { query: 'create' });
    expect(lookup.content[0].text).not.toContain('jira_create_issue');
    expect(lookup.content[0].text).toContain('github_create_pull_request');

    const schemaDisabled = runMetaTool('get_tool_schema', { name: 'jira_create_issue' });
    expect(schemaDisabled.isError).toBe(true);
    expect(schemaDisabled.content[0].text).toContain('Unknown: jira_create_issue');

    const schemaMixed = runMetaTool('get_tool_schema', { names: ['read_file', 'github_create_pull_request'] });
    expect(schemaMixed.isError).toBe(true);
    expect(schemaMixed.content[0].text).toContain('github_create_pull_request');
    expect(schemaMixed.content[0].text).toContain('Unknown tools: read_file');

    // While enablement is still loading, do not exclude tools prematurely.
    mockAppState.isLoadingEnablement = true;
    const whileLoading = runMetaTool('get_tool_schema', { name: 'jira_create_issue' });
    expect(whileLoading.isError).toBe(false);
    expect(JSON.parse(whileLoading.content[0].text)[0].name).toBe('jira_create_issue');
  });

  it('returns lossless minified JSON (>500 chars) from get_tool_schema for large enabled schemas', () => {
    const props = Object.fromEntries(
      Array.from({ length: 12 }, (_, i) => [
        `field_${i}`,
        { type: 'string', description: `Detailed description for field_${i} explaining its contract.` },
      ]),
    );
    mockAppState = {
      availableTools: [
        {
          name: 'big.tool',
          description: 'A tool with a large schema',
          input_schema: { type: 'object', required: ['field_0'], properties: props },
        },
      ],
      isLoadingEnablement: false,
      isToolEnabled: () => true,
    };

    const out = runMetaTool('get_tool_schema', { name: 'big.tool' });
    const text = out.content[0].text;
    expect(out.isError).toBe(false);
    expect(text.length).toBeGreaterThan(500);
    expect(text).not.toContain('\n  "');
    const parsed = JSON.parse(text);
    expect(parsed[0].input_schema.properties.field_11.description).toContain('field_11');
  });
});

describe('batch_call', () => {
  it('stops queued subcalls when the turn is canceled', async () => {
    const controller = new AbortController();
    const dispatch = vi.fn(async () => {
      controller.abort();
      return { content: [] };
    });
    const result = await runMetaTool('batch_call', { calls: [{ name: 'first' }, { name: 'second' }] }, dispatch, {
      signal: controller.signal,
    });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(result.isError).toBe(true);
  });
  it('executes subcalls sequentially and numbers results', async () => {
    const order: string[] = [];
    const callTool = async (name: string) => {
      order.push(name);
      return { content: [{ type: 'text', text: `${name} done` }] };
    };
    const out = await runMetaTool(
      'batch_call',
      {
        calls: [
          { name: 'a_tool', arguments: {} },
          { name: 'b_tool', arguments: { x: 1 } },
        ],
      },
      callTool,
    );
    expect(order).toEqual(['a_tool', 'b_tool']);
    expect(out.content[0].text).toContain('Batch of 2 calls (2 ok, 0 failed)');
    expect(out.content[0].text).toContain('## 1. a_tool — ok\na_tool done');
    expect(out.content[0].text).toContain('## 2. b_tool — ok');
  });

  it('preserves resolved subcall failures and successful error-like text in order', async () => {
    const out = await runMetaTool('batch_call', { calls: [{ name: 'bad' }, { name: 'good' }] }, async name => ({
      isError: name === 'bad',
      content: [{ type: 'text', text: name === 'bad' ? 'no match' : 'ERROR: example' }],
    }));
    expect(out.isError).toBe(true);
    expect(out.structuredContent.results).toMatchObject([
      { name: 'bad', isError: true },
      { name: 'good', isError: false },
    ]);
    expect(out.content[0].text).toContain('(1 ok, 1 failed)');
    expect(out.content[0].text).toContain('## 2. good — ok\nERROR: example');
  });

  it('isolates subcall errors instead of aborting the batch', async () => {
    const callTool = async (name: string) => {
      if (name === 'bad') throw new Error('boom');
      return { content: [{ type: 'text', text: 'fine' }] };
    };
    const out = await runMetaTool('batch_call', { calls: [{ name: 'bad' }, { name: 'good' }] }, callTool);
    expect(out.content[0].text).toContain('(1 ok, 1 failed)');
    expect(out.content[0].text).toContain('## 1. bad — ERROR\nboom');
    expect(out.content[0].text).toContain('## 2. good — ok\nfine');
  });

  it('rejects nested batch_call and malformed calls arrays', async () => {
    const callTool = async () => {
      throw new Error('must not run');
    };
    const nested = await runMetaTool(
      'batch_call',
      { calls: [{ name: 'batch_call', arguments: { calls: [] } }] },
      callTool,
    );
    expect(nested.isError).toBe(true);
    expect(nested.content[0].text).toContain('Nested batch_call is not allowed');
    const empty = await runMetaTool('batch_call', { calls: [] }, callTool);
    expect(empty.content[0].text).toContain('requires a "calls" array of 1-10');
    const noCalls = await runMetaTool('batch_call', {}, callTool);
    expect(noCalls.content[0].text).toContain('requires a "calls" array of 1-10');
  });
});
