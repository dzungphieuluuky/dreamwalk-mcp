import { describe, expect, it } from 'vitest';
import { evaluateCallGate } from '../../chrome-extension/src/background/callGate';
import { callEffect, canAutoRunProcess } from '../../chrome-extension/src/background/processCommand';
import { classifyCallRisk } from '../../pages/content/src/render_prescript/src/renderer/cardTransparency';

const SHELLS = [undefined, 'powershell', 'pwsh', 'powershell.exe'] as const;

const BYPASS_COMMANDS = [
  'echo "\\$(Remove-Item -Recurse -Force C:/important)"',
  'echo "a\\`" ; echo " ; Remove-Item -Recurse -Force C:/important # "',
  'echo "\\\\$(Remove-Item -Recurse -Force C:/important)"',
];

describe('PowerShell double-quote command guardrail', () => {
  const toolName = 'desktop-commander.start_process';
  const baseGate = {
    toolName,
    storedEnablement: [toolName],
    automated: true,
    commandGuardrail: true,
    destructive: false,
    bridgeMode: 'sse' as const,
    allowedTools: [toolName],
  };

  for (const shell of SHELLS) {
    const shellLabel = shell ?? 'omitted shell';

    it.each(BYPASS_COMMANDS)(`rejects %s (${shellLabel})`, command => {
      const args = shell === undefined ? { command } : { command, shell };

      expect(canAutoRunProcess(args)).toBe(false);
      expect(callEffect(toolName, args)).toBe('shell');

      const gate = evaluateCallGate({ ...baseGate, args });
      expect(gate.ok).toBe(false);
      expect(gate.reason).toContain('requires manual approval');
    });
  }

  it.each(['echo "a\\"', 'echo "a\\', 'echo "a\\\\\\"', 'echo "a\\`"'])(
    'rejects %s with trailing or escaped quote/backtick',
    command => {
      for (const shell of SHELLS) {
        const args = shell === undefined ? { command } : { command, shell };
        expect(canAutoRunProcess(args)).toBe(false);
        expect(callEffect(toolName, args)).toBe('shell');
        expect(evaluateCallGate({ ...baseGate, args }).ok).toBe(false);
      }
    },
  );

  it.each(['git status', 'pwd', 'echo "hello $HOME"'])('continues allowing safe readonly command %s', command => {
    for (const shell of SHELLS) {
      const args = shell === undefined ? { command } : { command, shell };
      expect(canAutoRunProcess(args)).toBe(true);
      expect(callEffect(toolName, args)).toBe('readonly');
      expect(evaluateCallGate({ ...baseGate, args }).ok).toBe(true);
    }
  });

  it('requires manual approval for project command npm test', () => {
    for (const shell of SHELLS) {
      const args = shell === undefined ? { command: 'npm test' } : { command: 'npm test', shell };
      expect(canAutoRunProcess(args)).toBe(false);
      expect(callEffect(toolName, args)).toBe('shell');
      const gate = evaluateCallGate({ ...baseGate, args });
      expect(gate.ok).toBe(false);
      expect(gate.reason).toMatch(/requires manual approval/i);
    }
  });
});

describe('RTK command guardrail allowlist & fail-closed checks', () => {
  const toolName = 'desktop-commander.start_process';
  const baseGate = {
    toolName,
    storedEnablement: [toolName],
    automated: true,
    commandGuardrail: true,
    destructive: false,
    bridgeMode: 'sse' as const,
    allowedTools: [toolName],
  };

  const ALLOWED_RTK = [
    'rtk git status --short',
    'rtk git diff --stat',
    'rtk rg foo src',
    'rtk grep -n foo a.ts',
    "rtk find . -name '*.ts'",
    'rtk ls -la',
    'rtk wc -l a.ts',
    'rtk diff a.ts b.ts',
    'rtk read -n --head-lines 50 src/app.ts',
    'rtk read --level=minimal src/app.ts',
    'rtk bypass git status',
    'rtk git status --short && rtk rg foo src | head -20',
  ];

  const BLOCKED_RTK = [
    'rtk',
    'rtk --skip-env git status',
    'rtk git status --skip-env',
    'rtk init',
    'rtk init --global',
    'rtk config',
    'rtk env',
    'rtk run sh -c id',
    'rtk test',
    'rtk npm test',
    'rtk git commit -m x',
    'rtk git push',
    'rtk find . -exec rm {} +',
    'rtk rg --pre=sh foo',
    'rtk tree -o /tmp/pwn',
    'rtk read --unknown a.ts',
    'rtk read -n',
    'rtk diff --foo a b',
    'rtk bypass',
    'rtk bypass npm test',
    'rtk bypass rm -rf /',
    'rtk bypass --skip-env git status',
    'rtk bypass rtk git status',
    'rtk git status > out.txt',
  ];

  it.each(ALLOWED_RTK)('allows read-only RTK command %s across shells', command => {
    for (const shell of SHELLS) {
      const args = shell === undefined ? { command } : { command, shell };
      expect(canAutoRunProcess(args)).toBe(true);
      expect(callEffect(toolName, args)).toBe('readonly');
      expect(evaluateCallGate({ ...baseGate, args }).ok).toBe(true);
      expect(classifyCallRisk(toolName, args).level).toBe('readonly');
    }
  });

  it.each(BLOCKED_RTK)('blocks unsafe or unsupported RTK command %s across shells', command => {
    for (const shell of SHELLS) {
      const args = shell === undefined ? { command } : { command, shell };
      expect(canAutoRunProcess(args)).toBe(false);
      expect(callEffect(toolName, args)).toBe('shell');
      expect(evaluateCallGate({ ...baseGate, args }).ok).toBe(false);
      expect(classifyCallRisk(toolName, args).level).toBe('shell');
    }
  });
});
