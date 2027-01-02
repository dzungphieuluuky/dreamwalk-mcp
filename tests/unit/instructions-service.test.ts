// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import {
  buildCompactInstructions,
  buildCurrentInstructions,
  instructionsState,
  resolveInstructionsForAction,
} from '../../pages/content/src/components/sidebar/Instructions/instructionsService';
import {
  catalogHash,
  estimatePromptTokens,
  generateBrowserPrimer,
  generateInstructionsCompact,
  generateInstructionsJson,
  getSessionToken,
  resetSessionTokenForTests,
} from '../../pages/content/src/components/sidebar/Instructions/instructionGeneratorCompact';
import { useAppState } from '../../pages/content/src/stores/appState';
import { initialUserPreferences } from '../../pages/content/src/stores/appState';
import { parseLiteralDirect } from '../../pages/content/src/render_prescript/src/parser/literalCommand';

const coreSuite = [
  {
    name: 'dreamwalk.read',
    description: 'Read a text file.',
    schema: JSON.stringify({ type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }),
  },
  {
    name: 'dreamwalk.edit',
    description: 'Edit a text file.',
    schema: JSON.stringify({ type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }),
  },
  {
    name: 'dreamwalk.sh',
    description: 'Run a shell command.',
    schema: JSON.stringify({ type: 'object', properties: { command: { type: 'string' } }, required: ['command'] }),
  },
  {
    name: 'dreamwalk.search',
    description: 'Search files.',
    schema: JSON.stringify({ type: 'object', properties: { query: { type: 'string' } }, required: ['query'] }),
  },
  {
    name: 'dreamwalk.run',
    description: 'Run sandboxed Code Mode JavaScript.',
    schema: JSON.stringify({ type: 'object', properties: { code: { type: 'string' } }, required: ['code'] }),
  },
];

describe('instructionsService (Code-Mode-first V3 prompt)', () => {
  beforeEach(() => {
    resetSessionTokenForTests();
    useAppState.setState({
      availableTools: coreSuite.map(t => ({ ...t, input_schema: JSON.parse(t.schema) })),
      enabledTools: new Set(coreSuite.map(t => t.name)),
      preferences: { ...initialUserPreferences, disabledPromptPlugins: [] },
      serverInfo: undefined,
    });
  });

  it('respects disabledPromptPlugins in buildCompactInstructions', () => {
    useAppState.setState({
      preferences: { ...initialUserPreferences, disabledPromptPlugins: ['anti-slop'] },
    });
    expect(buildCompactInstructions()).not.toContain('# Anti-slop code');
  });

  it('fits ALL 4 system.md prompt plugins in FULL inside the 950-token budget even with 200+ tools', () => {
    const hugeCatalog = [
      ...coreSuite,
      ...Array.from({ length: 210 }, (_, i) => ({
        name: `github.tool_${i}`,
        description: `GitHub operation ${i} with lots of prose.`,
        schema: JSON.stringify({ type: 'object', properties: { id: { type: 'string' } } }),
      })),
    ];
    const prompt = generateInstructionsCompact(hugeCatalog, undefined, false, 'unix', 'chatgpt.com', true);
    expect(estimatePromptTokens(prompt)).toBeLessThanOrEqual(950);
    expect(prompt).toContain('# Code principles');
    expect(prompt).toContain('# Anti-slop code');
    expect(prompt).toContain('# Performance optimization');
    expect(prompt).toContain('# Questions to ask yourself');
    expect(prompt).toContain('Providers: dreamwalk (fs, sh), github (210)');
    expect(prompt).toContain('* RTK: use `rtk` by default.');
    expect(prompt).toContain('Here are the user requests:');
  });

  it('emits a live parseable // @dw:run example in both compact and browser primer prompts', () => {
    const token = getSessionToken();
    const prompt = generateInstructionsCompact(coreSuite, undefined, false, 'unix', 'chatgpt.com', false);
    const match = /```js\n[\s\S]*?\n```/.exec(prompt);
    expect(match).not.toBeNull();
    const parsed = parseLiteralDirect(match![0]);
    expect(parsed.complete).toBe(true);
    expect(parsed.tool).toBe('dreamwalk.run');
    expect(match![0]).toContain(`// @dw:run ${token} #1`);
    expect(match![0]).toContain(`// @dw:end ${token} #1`);

    const primer = generateBrowserPrimer([{ name: 'browser_read_tab', description: 'Read a tab.' }]);
    const primerMatch = /```js\n[\s\S]*?\n```/.exec(primer);
    expect(primerMatch).not.toBeNull();
    expect(parseLiteralDirect(primerMatch![0]).complete).toBe(true);
  });

  it('honors hostOs windows/unix, customInstructions, selfReflections, and catalogHash stability', () => {
    const winPrompt = generateInstructionsCompact(coreSuite, 'Keep brief.', true, 'windows', 'chatgpt.com', false, [
      'Always return a summary object',
    ]);
    expect(winPrompt).toContain('PowerShell');
    expect(winPrompt).not.toContain('Bash');
    expect(winPrompt).toContain('<custom_instructions>\nKeep brief.\n</custom_instructions>');
    expect(winPrompt).toContain('[SELF-REFLECTION]: Always return a summary object');

    const full = generateInstructionsJson(coreSuite, undefined, false, 'unix', 'chatgpt.com', true);
    expect(full).toContain('[Dreamwalk Operational Instructions]');
    expect(full).toContain('## AVAILABLE TOOLS');

    const h1 = catalogHash(coreSuite, false, false, []);
    const h2 = catalogHash(coreSuite, true, false, []);
    const h3 = catalogHash(coreSuite, false, false, ['anti-slop']);
    expect(h1).not.toBe(h2);
    expect(h1).not.toBe(h3);

    const tokenA = getSessionToken();
    expect(getSessionToken()).toBe(tokenA);
    resetSessionTokenForTests();
    expect(getSessionToken()).toMatch(/^[A-Z2-9]{6}$/);
  });

  it('resolves instructions asynchronously and updates instructionsState', async () => {
    const built = buildCurrentInstructions();
    expect(built).toContain('// @dw:run');
    const resolved = await resolveInstructionsForAction();
    expect(resolved).toContain('// @dw:run');
    expect(typeof instructionsState.instructions).toBe('string');
  });

  it('changes catalogHash and Providers when deferred upstream providers are added or removed', () => {
    const base = [
      {
        name: 'dreamwalk.run',
        providerId: 'dreamwalk',
        description: 'Run Code Mode script.',
        schema: '{"type":"object"}',
        promptEager: true,
      },
      {
        name: 'dreamwalk.read',
        providerId: 'dreamwalk',
        description: 'Read a file.',
        schema: '{"type":"object"}',
        promptEager: false,
      },
    ];
    const withGithub = [
      ...base,
      {
        name: 'github.list_prs',
        providerId: 'github',
        description: 'List pull requests.',
        schema: '{"type":"object"}',
        promptEager: false,
      },
    ];
    const p1 = generateInstructionsCompact(base);
    const p2 = generateInstructionsCompact(withGithub);
    const h1 = /catalog:([0-9a-f]{8})/.exec(p1)?.[1];
    const h2 = /catalog:([0-9a-f]{8})/.exec(p2)?.[1];
    expect(h1).toBeTruthy();
    expect(h2).toBeTruthy();
    expect(h2).not.toBe(h1);
    expect(p1).not.toContain('github (1)');
    expect(p2).toContain('github (1)');
  });
});
