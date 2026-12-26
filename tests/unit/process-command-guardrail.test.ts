import { describe, expect, it } from 'vitest';
import { evaluateCallGate } from '../../chrome-extension/src/background/callGate';
import { callEffect, canAutoRunProcess } from '../../chrome-extension/src/background/processCommand';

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
