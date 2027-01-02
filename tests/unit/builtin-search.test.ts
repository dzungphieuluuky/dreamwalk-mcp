// @vitest-environment jsdom
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BUILTIN_TOOLS,
  DEFAULT_SEARCH_MAX_RESULTS,
  MAX_SEARCH_RESULTS,
  executeBuiltinTool,
} from '../../scripts/proxy/builtin-tools.mjs';
import {
  hasQueryInput,
  isProcessTool,
  needsCommandGuard,
  toolCapability,
} from '../../packages/core-protocol/src/tool-identity';
import { callEffect, toolHints } from '../../chrome-extension/src/background/processCommand';
import { evaluateCallGate } from '../../chrome-extension/src/background/callGate';
import { codingNudge } from '../../pages/content/src/services/result-trailer';
import { literalRows } from '../../pages/content/src/render_prescript/src/parser/literalCommand';
import {
  containsJSONFunctionCalls,
  extractJSONParameters,
} from '../../pages/content/src/render_prescript/src/parser/jsonFunctionParser';
import {
  catalogHash,
  filterPromptTools,
  generateInstructionsCompact,
  generateInstructionsJson,
  resolveCoreSuite,
} from '../../pages/content/src/components/sidebar/Instructions/instructionGeneratorCompact';

type SearchBackend = 'auto' | 'rg' | 'node';
const BACKENDS: SearchBackend[] = ['rg', 'node', 'auto'];

let workDir: string;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'dreamwalk-search-'));
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

function runSearch(args: Record<string, unknown>, searchBackend: SearchBackend = 'auto') {
  return executeBuiltinTool('search', args, { searchBackend });
}

function writeRel(relPath: string, content: string | Buffer) {
  const full = join(workDir, relPath);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, content);
  return full;
}

function complete(text: string) {
  const pre = document.createElement('pre');
  pre.textContent = text;
  return containsJSONFunctionCalls(pre).isComplete;
}

describe('BUILTIN_TOOLS search metadata & CLI help', () => {
  it('exports search constants, metadata, annotations, and schema properties', () => {
    expect(DEFAULT_SEARCH_MAX_RESULTS).toBe(50);
    expect(MAX_SEARCH_RESULTS).toBe(200);
    expect(BUILTIN_TOOLS.map(t => t.name)).toEqual(['read', 'edit', 'sh', 'search', 'job']);

    const searchTool = BUILTIN_TOOLS.find(t => t.name === 'search')!;
    expect(searchTool.annotations).toEqual({ readOnlyHint: true, destructiveHint: false });
    expect(searchTool.inputSchema.required).toEqual(['query']);
    expect(searchTool.inputSchema.properties).toMatchObject({
      query: { type: 'string' },
      path: { type: 'string' },
      glob: { type: 'string' },
      case_sensitive: { type: 'boolean' },
      fixed_strings: { type: 'boolean' },
      max_results: { type: 'integer', minimum: 1, maximum: 200 },
    });
  });

  it('mentions read, edit, search, and sh in dreamwalk CLI --help', () => {
    const out = execFileSync(process.execPath, [resolve('scripts/dreamwalk.mjs'), '--help'], {
      encoding: 'utf8',
    });
    expect(out).toMatch(/read,\s*edit,\s*search,\s*and\s+sh/i);
  });
});

describe('builtin search backend parity matrix', () => {
  describe.each(BACKENDS)('backend: %s', backend => {
    it('supports regex matching and literal fixed_strings with metacharacters', async () => {
      writeRel('a.ts', 'const cost = "$100(a)[b].*\\"q\\"";\nconst other = "x100ab";\n');

      const regexRes = await runSearch({ path: workDir, query: 'cost\\s*=\\s*"\\$100' }, backend);
      expect(regexRes.isError).toBeFalsy();
      const regexText = regexRes.content[0].text;
      expect(regexText).toContain('a.ts:1: const cost = "$100(a)[b].*\\"q\\"";');
      expect(regexText).not.toContain('a.ts:2:');

      const literal = '$100(a)[b].*"';
      writeRel('lit.ts', `val = ${literal}\nval = x100ab\n`);
      const fixedRes = await runSearch({ path: workDir, query: literal, fixed_strings: true }, backend);
      expect(fixedRes.isError).toBeFalsy();
      const fixedText = fixedRes.content[0].text;
      expect(fixedText).toContain('lit.ts:1: val = $100(a)[b].*"');
      expect(fixedText).not.toContain('lit.ts:2:');
    });

    it('defaults case_sensitive to true and supports case_sensitive: false', async () => {
      writeRel('case.txt', 'Needle\nneedle\nNEEDLE\n');

      const sensitive = await runSearch({ path: workDir, query: 'Needle' }, backend);
      expect(sensitive.isError).toBeFalsy();
      const sensText = sensitive.content[0].text;
      expect(sensText).toContain('case.txt:1: Needle');
      expect(sensText).not.toContain('case.txt:2:');
      expect(sensText).not.toContain('case.txt:3:');

      const insensitive = await runSearch({ path: workDir, query: 'Needle', case_sensitive: false }, backend);
      expect(insensitive.isError).toBeFalsy();
      const insText = insensitive.content[0].text;
      expect(insText).toContain('case.txt:1: Needle');
      expect(insText).toContain('case.txt:2: needle');
      expect(insText).toContain('case.txt:3: NEEDLE');
    });

    it('returns sorted POSIX relative paths for directory search and basename for single-file search', async () => {
      writeRel('z/last.ts', 'hit-marker\n');
      writeRel('a/first.ts', 'hit-marker\n');
      const single = writeRel('sub/only.ts', 'hit-marker\n');

      const dirRes = await runSearch({ path: workDir, query: 'hit-marker' }, backend);
      expect(dirRes.isError).toBeFalsy();
      const dirLines = dirRes.content[0].text.split('\n');
      expect(dirLines[0]).toMatch(
        new RegExp(
          `^\\[search "hit-marker" in ${escapeRegex(resolve(workDir))} · 3 of 3 match(?:es)? across 3 file(?:s)?\\]$`,
        ),
      );
      expect(dirLines.slice(1)).toEqual([
        'a/first.ts:1: hit-marker',
        'sub/only.ts:1: hit-marker',
        'z/last.ts:1: hit-marker',
      ]);

      const fileRes = await runSearch({ path: single, query: 'hit-marker' }, backend);
      expect(fileRes.isError).toBeFalsy();
      const fileLines = fileRes.content[0].text.split('\n');
      expect(fileLines[0]).toMatch(
        new RegExp(
          `^\\[search "hit-marker" in ${escapeRegex(resolve(single))} · 1 of 1 match(?:es)? across 1 file(?:s)?\\]$`,
        ),
      );
      expect(fileLines[1]).toBe(`${basename(single)}:1: hit-marker`);
    });

    it('filters paths with glob patterns including brace expansion and negation', async () => {
      writeRel('root.ts', 'glob-hit\n');
      writeRel('root.js', 'glob-hit\n');
      writeRel('root.md', 'glob-hit\n');
      writeRel('src/nested/mod.mjs', 'glob-hit\n');
      writeRel('src/nested/mod.test.ts', 'glob-hit\n');
      writeRel('src/nested/mod.ts', 'glob-hit\n');

      const tsOnly = await runSearch({ path: workDir, query: 'glob-hit', glob: '*.ts' }, backend);
      expect(tsOnly.isError).toBeFalsy();
      const tsText = tsOnly.content[0].text;
      expect(tsText.split('\n')[0]).toContain('*.ts');
      expect(tsText).toContain('root.ts:1:');
      expect(tsText).toContain('src/nested/mod.ts:1:');
      expect(tsText).not.toContain('root.js:');
      expect(tsText).not.toContain('root.md:');

      const nestedMjs = await runSearch({ path: workDir, query: 'glob-hit', glob: 'src/**/*.mjs' }, backend);
      expect(nestedMjs.isError).toBeFalsy();
      expect(nestedMjs.content[0].text).toContain('src/nested/mod.mjs:1:');
      expect(nestedMjs.content[0].text).not.toContain('root.ts:');

      const brace = await runSearch({ path: workDir, query: 'glob-hit', glob: '*.{ts,js}' }, backend);
      expect(brace.isError).toBeFalsy();
      expect(brace.content[0].text).toContain('root.ts:1:');
      expect(brace.content[0].text).toContain('root.js:1:');
      expect(brace.content[0].text).not.toContain('root.md:');

      const negated = await runSearch({ path: workDir, query: 'glob-hit', glob: '!*.test.ts' }, backend);
      expect(negated.isError).toBeFalsy();
      expect(negated.content[0].text).toContain('src/nested/mod.ts:1:');
      expect(negated.content[0].text).not.toContain('mod.test.ts:');
    });

    it('caps default results at 50, respects max_results, clamps >200 to 200, and reports 500+ overflow', async () => {
      const lines = Array.from({ length: 560 }, (_, i) => `row-${i + 1} cap-token`).join('\n') + '\n';
      writeRel('many.txt', lines);

      const defaultRes = await runSearch({ path: workDir, query: 'cap-token' }, backend);
      expect(defaultRes.isError).toBeFalsy();
      const defaultText = defaultRes.content[0].text;
      expect(defaultText).toContain('50 of 500+');
      expect(defaultText).toContain('truncated at 50 of 500+');
      expect(defaultText).toContain('narrow query, path, or glob');
      expect(defaultText.match(/^many\.txt:\d+: /gm)).toHaveLength(50);

      const customRes = await runSearch({ path: workDir, query: 'cap-token', max_results: 5 }, backend);
      expect(customRes.isError).toBeFalsy();
      expect(customRes.content[0].text.match(/^many\.txt:\d+: /gm)).toHaveLength(5);

      const clampedRes = await runSearch({ path: workDir, query: 'cap-token', max_results: 999 }, backend);
      expect(clampedRes.isError).toBeFalsy();
      const clampedText = clampedRes.content[0].text;
      expect(clampedText.match(/^many\.txt:\d+: /gm)).toHaveLength(200);
      expect(clampedText).toContain('200 of 500+');
    });

    it('reports exact overflow count below the 500+ ceiling', async () => {
      writeRel('sixtyfive.ts', Array.from({ length: 65 }, (_, i) => `needle-${i + 1}`).join('\n') + '\n');
      const res = await runSearch({ path: workDir, query: 'needle-' }, backend);
      expect(res.isError).toBeFalsy();
      const text = res.content[0].text;
      expect(text).toContain('50 of 65');
      expect(text).toContain('truncated at 50 of 65');
      expect(text).toContain('narrow query, path, or glob');
    });

    it('truncates long lines at 240 chars with ellipsis and enforces 64 KiB output byte cap', async () => {
      writeRel('min.js', `LONG_LINE_${'x'.repeat(400)}\n`);
      const longRes = await runSearch({ path: workDir, query: 'LONG_LINE_' }, backend);
      expect(longRes.isError).toBeFalsy();
      const matchLine = longRes.content[0].text.split('\n')[1]!;
      const snippet = matchLine.replace(/^min\.js:1: /, '');
      expect(snippet.endsWith('…')).toBe(true);
      expect(snippet.length).toBeLessThanOrEqual(241);

      // Build 200 matches whose formatted lines exceed 65536 bytes even after 240-char snippet truncation.
      const deepDir = join('d'.repeat(40), 'e'.repeat(40), 'f'.repeat(40), 'g'.repeat(40));
      for (let i = 0; i < 200; i++) {
        writeRel(join(deepDir, `file-${String(i).padStart(3, '0')}.ts`), `BYTE_CAP_${'y'.repeat(300)}\n`);
      }
      const capRes = await runSearch({ path: workDir, query: 'BYTE_CAP_', max_results: 200 }, backend);
      expect(capRes.isError).toBeFalsy();
      expect(capRes.content[0].text).toContain('truncated at 65536 bytes');
    });

    it('skips binary files, invalid UTF-8 files, node_modules, .git, and symlink cycles', async () => {
      writeRel('ok.txt', 'safe-needle\n');
      writeRel('bin.dat', Buffer.from('safe-needle\0binary'));
      writeRel('bad-utf8.txt', Buffer.concat([Buffer.from('safe-needle '), Buffer.from([0xff, 0xfe, 0xfd])]));
      writeRel('node_modules/pkg/index.js', 'safe-needle\n');
      writeRel('.git/config', 'safe-needle\n');

      const loopDir = join(workDir, 'loop');
      mkdirSync(loopDir, { recursive: true });
      writeFileSync(join(loopDir, 'inside.txt'), 'safe-needle\n');
      symlinkSync(workDir, join(loopDir, 'cycle'));

      const res = await runSearch({ path: workDir, query: 'safe-needle' }, backend);
      expect(res.isError).toBeFalsy();
      const text = res.content[0].text;
      expect(text).toContain('ok.txt:1: safe-needle');
      expect(text).toContain('loop/inside.txt:1: safe-needle');
      expect(text).not.toContain('bin.dat');
      expect(text).not.toContain('bad-utf8.txt');
      expect(text).not.toContain('node_modules');
      expect(text).not.toContain('.git');
      expect(text).not.toContain('cycle/');
    });

    it('formats zero matches cleanly without error', async () => {
      writeRel('empty.txt', 'nothing here\n');
      const res = await runSearch({ path: workDir, query: 'absent-needle' }, backend);
      expect(res.isError).toBeFalsy();
      expect(res.content[0].text).toBe(
        `[search "absent-needle" in ${resolve(workDir)} · 0 matches]\nNo matches found.`,
      );
    });

    it('returns isError: true for invalid inputs', async () => {
      const cases: Array<Record<string, unknown>> = [
        { path: workDir, query: '' },
        { path: workDir, query: 'bad\0query' },
        { path: join(workDir, 'bad\0path'), query: 'x' },
        { path: workDir, query: 'x', glob: '*.ts\0' },
        { path: workDir, query: '(unclosed[' },
        { path: join(workDir, 'missing-dir'), query: 'x' },
        { path: workDir, query: 'x', case_sensitive: 'false' },
        { path: workDir, query: 'x', fixed_strings: 1 },
        { path: workDir, query: 'x', max_results: 0 },
        { path: workDir, query: 'x', max_results: -5 },
        { path: workDir, query: 'x', max_results: 1.5 },
      ];
      for (const args of cases) {
        const res = await runSearch(args, backend);
        expect(res.isError, JSON.stringify(args)).toBe(true);
      }
    });
  });

  it('produces identical output between rg and node backends', async () => {
    writeRel('src/alpha.ts', 'const foo = "$1";\nconst FOO = "$2";\n');
    writeRel('src/beta.js', 'const foo = "$3";\n');

    const queries = [
      { path: workDir, query: 'foo', case_sensitive: false },
      { path: workDir, query: '$1', fixed_strings: true },
      { path: workDir, query: 'foo', glob: '*.ts' },
      { path: workDir, query: 'never-found' },
    ];
    for (const args of queries) {
      const rgRes = await runSearch(args, 'rg');
      const nodeRes = await runSearch(args, 'node');
      expect(rgRes.isError).toBeFalsy();
      expect(nodeRes.isError).toBeFalsy();
      expect(rgRes.content[0].text).toBe(nodeRes.content[0].text);
    }
  });
});

describe('search protocol, policy, nudges, parser, and compact instructions', () => {
  it('classifies dreamwalk.search capability and validates hasQueryInput', () => {
    expect(toolCapability('dreamwalk.search')).toBe('search');
    expect(isProcessTool('dreamwalk.search')).toBe(false);
    expect(needsCommandGuard('dreamwalk.search')).toBe(false);

    expect(hasQueryInput(undefined)).toBeUndefined();
    expect(hasQueryInput({ type: 'object' })).toBeUndefined();
    expect(hasQueryInput({ type: 'object', properties: { query: { type: 'string' } } })).toBe(true);
    expect(hasQueryInput(JSON.stringify({ type: 'object', properties: { query: {} } }))).toBe(true);
    expect(hasQueryInput('not-json')).toBe(false);
    expect(hasQueryInput({ type: 'array', properties: { query: { type: 'string' } } })).toBe(false);
    expect(hasQueryInput({ type: 'object', properties: { path: { type: 'string' } } })).toBe(false);
    expect(hasQueryInput({ type: 'object', properties: { query: { type: 'number' } } })).toBe(false);
  });

  it('treats dreamwalk.search as readonly and permits automated calls with Command Guardrail active', () => {
    const searchTool = BUILTIN_TOOLS.find(t => t.name === 'search')!;
    const hints = toolHints({
      inputSchema: searchTool.inputSchema,
      annotations: searchTool.annotations,
    });
    expect(callEffect('dreamwalk.search', { query: 'foo$' } as never, hints)).toBe('readonly');

    const decision = evaluateCallGate({
      toolName: 'dreamwalk.search',
      args: { query: 'foo$"*`bar`' } as never,
      automated: true,
      commandGuardrail: true,
      bridgeMode: 'sse',
      storedEnablement: ['dreamwalk.search'],
      ...hints,
    });
    expect(decision.ok).toBe(true);
  });

  it('emits no codingNudge for dreamwalk.search', () => {
    expect(codingNudge('dreamwalk.search', { query: 'foo' }, false)).toBeUndefined();
    expect(codingNudge('dreamwalk.search', { query: 'foo' }, true)).toBeUndefined();
  });

  it('parses valid @@DW_CALL search blocks and rejects invalid headers/bodies', () => {
    const token = 'ABCDEF';
    const valid = [
      '~~~text',
      `@@DW_CALL ${token} ${JSON.stringify({
        id: 4,
        tool: 'dreamwalk.search',
        query: 'needle$',
        path: 'src',
        glob: '*.ts',
        case_sensitive: false,
        fixed_strings: true,
        max_results: 25,
      })}`,
      `@@DW_END ${token} 4`,
      '~~~',
    ].join('\n');

    expect(literalRows(valid).error).toBeUndefined();
    expect(complete(valid)).toBe(true);
    expect(extractJSONParameters(valid)).toEqual({
      query: 'needle$',
      path: 'src',
      glob: '*.ts',
      case_sensitive: false,
      fixed_strings: true,
      max_results: 25,
    });

    const invalidCases: Array<{ label: string; block: string }> = [
      {
        label: 'missing query',
        block: `~~~text\n@@DW_CALL ${token} {"id":1,"tool":"dreamwalk.search"}\n@@DW_END ${token} 1\n~~~`,
      },
      {
        label: 'empty query',
        block: `~~~text\n@@DW_CALL ${token} {"id":1,"tool":"dreamwalk.search","query":""}\n@@DW_END ${token} 1\n~~~`,
      },
      {
        label: 'unexpected body line',
        block: `~~~text\n@@DW_CALL ${token} {"id":1,"tool":"dreamwalk.search","query":"x"}\nstray body\n@@DW_END ${token} 1\n~~~`,
      },
      {
        label: 'unknown header field',
        block: `~~~text\n@@DW_CALL ${token} {"id":1,"tool":"dreamwalk.search","query":"x","extra":1}\n@@DW_END ${token} 1\n~~~`,
      },
      {
        label: 'max_results 0',
        block: `~~~text\n@@DW_CALL ${token} {"id":1,"tool":"dreamwalk.search","query":"x","max_results":0}\n@@DW_END ${token} 1\n~~~`,
      },
      {
        label: 'max_results -1',
        block: `~~~text\n@@DW_CALL ${token} {"id":1,"tool":"dreamwalk.search","query":"x","max_results":-1}\n@@DW_END ${token} 1\n~~~`,
      },
      {
        label: 'max_results 1.5',
        block: `~~~text\n@@DW_CALL ${token} {"id":1,"tool":"dreamwalk.search","query":"x","max_results":1.5}\n@@DW_END ${token} 1\n~~~`,
      },
      {
        label: 'non-boolean fixed_strings',
        block: `~~~text\n@@DW_CALL ${token} {"id":1,"tool":"dreamwalk.search","query":"x","fixed_strings":"yes"}\n@@DW_END ${token} 1\n~~~`,
      },
      {
        label: 'non-boolean case_sensitive',
        block: `~~~text\n@@DW_CALL ${token} {"id":1,"tool":"dreamwalk.search","query":"x","case_sensitive":0}\n@@DW_END ${token} 1\n~~~`,
      },
      {
        label: 'empty path',
        block: `~~~text\n@@DW_CALL ${token} {"id":1,"tool":"dreamwalk.search","query":"x","path":""}\n@@DW_END ${token} 1\n~~~`,
      },
      {
        label: 'whitespace glob',
        block: `~~~text\n@@DW_CALL ${token} {"id":1,"tool":"dreamwalk.search","query":"x","glob":"   "}\n@@DW_END ${token} 1\n~~~`,
      },
    ];
    for (const { label, block } of invalidCases) {
      expect(literalRows(block).error, label).toBeTruthy();
      expect(complete(block), label).toBe(false);
    }
  });

  it('generates 4-tool compact & json instructions within budget and preserves 3-tool legacy suite', () => {
    const fourTools = BUILTIN_TOOLS.filter(t => t.name !== 'job').map(tool => ({
      name: `dreamwalk.${tool.name}`,
      description: tool.description,
      schema: JSON.stringify(tool.inputSchema),
    }));
    const threeTools = fourTools.filter(t => t.name !== 'dreamwalk.search');

    const compact = generateInstructionsCompact(fourTools, undefined, false, 'unix', 'chatgpt.com', false);
    expect(compact).toContain('dreamwalk.search');
    expect(compact).toContain('4) Search');
    expect(compact.length).toBeLessThanOrEqual(3800);
    const examples = [...compact.matchAll(/^~~~text\n[\s\S]*?\n~~~$/gm)].map(m => m[0]);
    expect(examples).toHaveLength(4);
    for (const example of examples) expect(complete(example)).toBe(true);
    expect(extractJSONParameters(examples[3]!)).toEqual({ query: 'foo', path: 'src' });

    const compactRtk = generateInstructionsCompact(fourTools, undefined, false, 'unix', 'chatgpt.com', true);
    expect(compactRtk.length).toBeLessThanOrEqual(3800);

    const jsonPrompt = generateInstructionsJson(fourTools, undefined, false, 'unix', 'chatgpt.com', false);
    expect(jsonPrompt).toContain('dreamwalk.search');
    expect(jsonPrompt).toContain('4) Search');

    // Unrelated other.search without a query property must be skipped.
    const unrelated = [
      ...threeTools.map(t => ({ ...t, name: t.name.replace('dreamwalk.', 'other.') })),
      {
        name: 'other.search',
        description: 'Web search without query property',
        schema: JSON.stringify({ type: 'object', properties: { term: { type: 'string' } } }),
      },
    ];
    const unrelatedSuite = resolveCoreSuite(unrelated)!;
    expect('search' in unrelatedSuite).toBe(false);
    expect(filterPromptTools(unrelated).map(t => t.name)).toEqual(['other.read', 'other.edit', 'other.sh']);

    // Toggling dreamwalk.search updates catalogHash.
    expect(catalogHash(fourTools)).not.toBe(catalogHash(threeTools));

    // Legacy 3-tool suite stays strictly 3 tools within the compact budget.
    const legacySuite = resolveCoreSuite(threeTools)!;
    expect('search' in legacySuite).toBe(false);
    const legacyPrompt = generateInstructionsCompact(threeTools, undefined, false, 'unix', 'chatgpt.com', false);
    expect(legacyPrompt.length).toBeLessThanOrEqual(3600);
    expect(legacyPrompt).not.toContain('dreamwalk.search');
    expect(legacyPrompt).not.toContain('4) Search');
    expect([...legacyPrompt.matchAll(/^~~~text\n[\s\S]*?\n~~~$/gm)]).toHaveLength(3);
  });
});

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
