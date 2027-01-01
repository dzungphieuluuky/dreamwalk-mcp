// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { evaluateCallGate } from '../../chrome-extension/src/background/callGate';
import { canAutoRunProcess, toolHints } from '../../chrome-extension/src/background/processCommand';
import { classifyCallRisk } from '../../pages/content/src/render_prescript/src/renderer/cardTransparency';
import {
  filterPromptTools,
  resolveCoreSuite,
} from '../../pages/content/src/components/sidebar/Instructions/instructionGeneratorCompact';

it.each([
  'npm test',
  'pnpm build 2>&1 | tail -30',
  'git status && cargo check',
  'cd src && python3 -m pytest -q',
  'node --test',
  'make',
  'go test ./...',
  'cd /tmp/evil && make',
])('fails closed on project command %s and classifies it as shell', command => {
  const args = { command };
  expect(canAutoRunProcess(args)).toBe(false);
  for (const toolName of ['sample.start_process', 'dreamwalk.sh']) {
    const input = {
      toolName,
      args,
      automated: true,
      commandGuardrail: true,
      storedEnablement: [toolName],
      readOnly: true,
    };
    expect(evaluateCallGate({ ...input, bridgeMode: 'sse' }).ok).toBe(false);
    expect(classifyCallRisk(toolName, args, { readOnly: true }).level).toBe('shell');
    expect(evaluateCallGate({ ...input, bridgeMode: 'native', trustedBridges: ['native'] }).ok).toBe(false);
    const bridgePolicies = { loopback: { trusted: true, allowedTools: [] } };
    expect(evaluateCallGate({ ...input, bridgeMode: 'loopback', bridgePolicies }).ok).toBe(false);
    expect(
      evaluateCallGate({
        ...input,
        bridgeMode: 'native',
        bridgePolicies: { native: { trusted: false, allowedTools: [toolName] } },
      }).ok,
    ).toBe(false);
    expect(evaluateCallGate({ ...input, automated: false, bridgeMode: 'sse' }).ok).toBe(true);
  }
});

it('keeps quoted project command text separate from an executable stage', () => {
  expect(classifyCallRisk('sample.start_process', { command: 'echo "npm test" | head -1' }).level).toBe('readonly');
  expect(classifyCallRisk('dreamwalk.sh', { command: 'git status && pwd' }).level).toBe('readonly');
});

it('requires effect evidence, even for familiar names, and handles conflicting hints conservatively', () => {
  expect(classifyCallRisk('vendor.read').label).toBe('Action');
  expect(classifyCallRisk('vendor.read', {}, { readOnly: false }).level).not.toBe('readonly');
  expect(classifyCallRisk('vendor.list', {}, { readOnly: true, destructive: true }).label).toBe('Modifies state');
  expect(classifyCallRisk('vendor.probe', {}, { readOnly: true }).level).toBe('readonly');
});

it('does not turn an unrelated suffix into a shell privilege', () => {
  const toolName = 'sample.publish_sh';
  const input = {
    toolName,
    args: { command: 'pwd' },
    automated: true,
    commandGuardrail: true,
    destructive: true,
    storedEnablement: [toolName],
  };
  expect(evaluateCallGate(input).ok).toBe(false);
  expect(classifyCallRisk(toolName, input.args, { destructive: true }).level).toBe('mutating');
});

it.each(['sample.publish_sh', 'other_start_process', 'SAMPLE.SH'])(
  'keeps command validation for legacy spelling %s even when allowlisted',
  toolName => {
    expect(
      evaluateCallGate({
        toolName,
        automated: true,
        commandGuardrail: true,
        storedEnablement: [toolName],
        allowedTools: [toolName],
        args: { command: 'bash script.sh' },
      }).ok,
    ).toBe(false);
  },
);

it('requires positive non-conflicting discovery hints on trusted bridges', () => {
  const toolName = 'lab.sh';
  const input = {
    toolName,
    bridgeMode: 'native',
    automated: true,
    commandGuardrail: true,
    args: { command: 'pwd' },
    trustedBridges: ['native'],
    bridgePolicies: { native: { trusted: true, allowedTools: [] } },
    storedEnablement: [toolName],
  };
  expect(evaluateCallGate(input).ok).toBe(false);
  expect(evaluateCallGate({ ...input, readOnly: true, destructive: true }).ok).toBe(false);
  expect(evaluateCallGate({ ...input, readOnly: true, destructive: false }).ok).toBe(true);
});

it.each(['inputSchema', 'input_schema'])('checks the discovered %s before applying shell conventions', key => {
  const toolName = 'sample.sh';
  const hints = toolHints({
    providerId: 'sample',
    annotations: { readOnlyHint: true, destructiveHint: true },
    [key]: { type: 'object', properties: { message: { type: 'string' } } },
  });
  const args = { command: 'pwd' };
  expect(hints.commandCompatible).toBe(false);
  expect(classifyCallRisk(toolName, args, hints).level).not.toBe('readonly');
  expect(
    evaluateCallGate({
      toolName,
      args,
      ...hints,
      automated: true,
      commandGuardrail: true,
      storedEnablement: [toolName],
    }).ok,
  ).toBe(false);
});

it('skips an unrelated sh schema in favor of a compatible shell in the prompt', () => {
  const other = {
    name: 'other.sh',
    schema: JSON.stringify({ type: 'object', properties: { text: { type: 'string' } } }),
  };
  const shell = {
    name: 'lab.start_process',
    schema: JSON.stringify({ type: 'object', properties: { command: { type: 'string' } } }),
  };
  expect(filterPromptTools([other, shell])).toEqual([shell]);
});

it('uses one provider per prompt suite and falls back to an actual shell', () => {
  const mixed = ['one.read', 'two.edit', 'three.sh'].map(name => ({ name }));
  expect(resolveCoreSuite(mixed)).toBeNull();
  expect(filterPromptTools(mixed).map(t => t.name)).toEqual(['three.sh']);
  const tools = ['lab.team.read', 'lab.team.edit', 'lab.team.sh'].map(name => ({ name, providerId: 'lab.team' }));
  expect(resolveCoreSuite(tools)).toEqual({ read: tools[0], edit: tools[1], sh: tools[2] });
});
