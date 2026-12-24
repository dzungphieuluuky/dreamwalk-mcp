// @vitest-environment jsdom
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  containsJSONFunctionCalls,
  extractJSONParameters,
} from '../../pages/content/src/render_prescript/src/parser/jsonFunctionParser';
import {
  generateInstructionsCompact,
  resetSessionDelimiterForTests,
  type HostOs,
} from '../../pages/content/src/components/sidebar/Instructions/instructionGeneratorCompact';

const CORE_SUITE_TOOLS = [
  {
    name: 'dreamwalk.read',
    schema: JSON.stringify({
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path to read' },
        start: { type: 'number', description: 'Start line number' },
        end: { type: 'number', description: 'End line number' },
      },
      required: ['path'],
    }),
    description: 'Read a file slice with optional line range.',
  },
  {
    name: 'dreamwalk.edit',
    schema: JSON.stringify({
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Target file path' },
        mode: { type: 'string', description: 'Edit mode: replace, write, or append' },
      },
      required: ['path'],
    }),
    description: 'Create or edit a file using verbatim parts.',
  },
  {
    name: 'dreamwalk.sh',
    schema: JSON.stringify({
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to execute' },
        timeout_ms: { type: 'number', description: 'Timeout in milliseconds' },
        cwd: { type: 'string', description: 'Working directory' },
      },
      required: ['command'],
    }),
    description: 'Run a shell command on the user machine.',
  },
];

const LEGACY_START_PROCESS_TOOLS = [
  {
    name: 'desktop.start_process',
    schema: JSON.stringify({
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to run' },
        timeout_ms: { type: 'number', description: 'Command timeout in milliseconds' },
        shell: { type: 'string', description: 'Optional shell override' },
      },
      required: ['command', 'timeout_ms'],
    }),
    description: 'Run a shell command on the user machine.',
  },
];

const OS_LIST: HostOs[] = ['unix', 'windows'];
const HOSTS: Array<string | undefined> = [undefined, 'gemini.google.com', 'chatgpt.com', 'claude.ai'];

const originalLocationDescriptor = Object.getOwnPropertyDescriptor(window, 'location');

function isCompleteExample(text: string): boolean {
  const pre = document.createElement('pre');
  pre.textContent = text;
  return containsJSONFunctionCalls(pre).isComplete;
}

function withHostname<T>(hostname: string | undefined, fn: () => T): T {
  const targetHost = hostname ?? 'localhost';
  const mockLocation = {
    href: `https://${targetHost}/c/test`,
    hostname: targetHost,
    pathname: '/c/test',
    search: '',
  } as Location;

  let mocked = false;
  try {
    Object.defineProperty(window, 'location', {
      value: mockLocation,
      configurable: true,
      writable: true,
    });
    mocked = true;
  } catch {
    // Fallback if location is non-configurable in this environment.
  }

  try {
    return fn();
  } finally {
    if (mocked && originalLocationDescriptor) {
      Object.defineProperty(window, 'location', originalLocationDescriptor);
    }
  }
}

function extractFencedExamples(prompt: string): string[] {
  return [...prompt.matchAll(/^~~~text\n@@DW_CALL [\s\S]*?\n@@DW_END [^\n]*\n~~~$/gm)].map(m => m[0]);
}

afterEach(() => {
  resetSessionDelimiterForTests();
  if (originalLocationDescriptor) {
    try {
      Object.defineProperty(window, 'location', originalLocationDescriptor);
    } catch {
      // Ignore restore failure when descriptor was not replaced.
    }
  }
});

describe('Phase A: compact core-suite prompt budget & invariants', () => {
  for (const os of OS_LIST) {
    for (const host of HOSTS) {
      it(`meets budget and invariants for os=${os} host=${host ?? 'default'}`, () => {
        const prompt = withHostname(host, () =>
          generateInstructionsCompact(CORE_SUITE_TOOLS, undefined, false, os, host),
        );
        console.log(`[phase-a][core-suite] os=${os} host=${host ?? 'default'} length=${prompt.length}`);

        expect(prompt.length).toBeLessThanOrEqual(1250);
        expect(prompt).toContain('HOW TO CALL THE TOOL');
        expect(prompt).toContain('batch all necessary terminal commands');
        expect(prompt).toContain('catalog:');
        expect(prompt).toContain('@@DW_PART');
        expect(prompt).toContain('dreamwalk.read');
        expect(prompt).toContain('dreamwalk.edit');
        expect(prompt).toContain('dreamwalk.sh');
        expect(prompt.match(/Do not append commentary or repeat the call/g)).toHaveLength(1);

        const examples = extractFencedExamples(prompt);
        expect(examples).toHaveLength(3);
        for (const example of examples) {
          expect(isCompleteExample(example), example).toBe(true);
        }

        expect(prompt).not.toContain('<function_results>');
        expect(prompt).not.toContain('function_calls');
        expect(prompt).not.toContain('ONE single start_process call');

        if (os === 'unix') {
          expect(prompt).toContain('Bash');
        } else {
          expect(prompt).toContain('PowerShell');
          expect(prompt).toContain('Windows');
        }
      });
    }
  }
});

describe('Phase A: compact legacy start_process prompt budget & invariants', () => {
  for (const os of OS_LIST) {
    for (const host of HOSTS) {
      it(`meets budget and invariants for os=${os} host=${host ?? 'default'}`, () => {
        const prompt = withHostname(host, () =>
          generateInstructionsCompact(LEGACY_START_PROCESS_TOOLS, undefined, false, os, host),
        );
        console.log(`[phase-a][legacy-start_process] os=${os} host=${host ?? 'default'} length=${prompt.length}`);

        expect(prompt.length).toBeLessThanOrEqual(1400);
        expect(prompt).toContain('HOW TO CALL THE TOOL');
        expect(prompt).toContain('Always use the exact function name "desktop.start_process"');
        expect(prompt).toContain('Never shorten it to "start_process"');
        expect(prompt).toContain('batch all necessary terminal commands');
        expect(prompt.match(/Do not append commentary or repeat the call/g)).toHaveLength(1);
        expect(prompt).toContain('catalog:');

        const examples = extractFencedExamples(prompt);
        expect(examples.length).toBeGreaterThanOrEqual(1);
        const example = examples[0]!;
        expect(isCompleteExample(example), example).toBe(true);

        if (os === 'unix') {
          expect(example).toContain("cd /repo && grep -rn 'foo' src/ && npm test");
        } else {
          expect(prompt).toContain('PowerShell');
          expect(extractJSONParameters(example).command).toContain('npm test');
        }

        expect(prompt).not.toContain('<function_results>');
        expect(prompt).not.toContain('function_calls');
      });
    }
  }
});

describe('Phase A: single-generator consolidation', () => {
  it('exports generateInstructionsJson from instructionGeneratorCompact with parameter descriptions, catalog, and parseable examples', async () => {
    const mod =
      (await import('../../pages/content/src/components/sidebar/Instructions/instructionGeneratorCompact')) as Record<
        string,
        unknown
      >;
    expect(typeof mod.generateInstructionsJson).toBe('function');

    const generateInstructionsJson = mod.generateInstructionsJson as typeof generateInstructionsCompact;
    const prompt = generateInstructionsJson(CORE_SUITE_TOOLS, undefined, false, 'unix');

    expect(prompt).toContain('catalog:');
    expect(prompt).toContain('File path to read');
    expect(prompt).toContain('Target file path');
    expect(prompt).toContain('Shell command to execute');

    const examples = extractFencedExamples(prompt);
    expect(examples.length).toBeGreaterThanOrEqual(1);
    for (const example of examples) {
      expect(isCompleteExample(example), example).toBe(true);
    }
  });
});

describe('Phase A: dead-file pruning', () => {
  const DEAD_FILES = [
    'pages/content/src/components/sidebar/Instructions/schema_converter.ts',
    'pages/content/src/components/sidebar/Instructions/instructionGeneratorJson.ts',
    'pages/content/src/components/sidebar/Instructions/website_specific_instruction/chatgpt.ts',
    'pages/content/src/components/sidebar/Instructions/website_specific_instruction/gemini.ts',
    'pages/content/src/core/performance.ts',
    'pages/content/src/core/error-handler.ts',
    'pages/content/src/core/circuit-breaker.ts',
  ];

  it.each(DEAD_FILES)('removes dead file %s', relPath => {
    expect(existsSync(resolve(process.cwd(), relPath))).toBe(false);
  });
});
