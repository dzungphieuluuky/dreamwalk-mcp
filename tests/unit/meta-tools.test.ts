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
    expect(out.content[0].text).toContain('No stored result for call_id "nope"');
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

vi.mock('../../pages/content/src/stores/tool.store', () => ({
  useToolStore: { getState: () => ({ availableTools: fakeTools }) },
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
});

describe('runMetaTool tool_lookup prefetch', () => {
  beforeEach(() => vi.clearAllMocks());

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
});
