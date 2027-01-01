import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { evaluateCallGate, migrateLegacyBridgePolicies } from '../../chrome-extension/src/background/callGate';

describe('background callGate', () => {
  it('blocks disabled tools when enablement state exists in storage', () => {
    const res = evaluateCallGate({
      toolName: 'delete_file',
      storedEnablement: ['read_file', 'list_directory'],
    });
    expect(res.ok).toBe(false);
    expect(res.reason).toContain('disabled');
  });

  it('allows enabled tools when no trust restriction blocks them', () => {
    const res = evaluateCallGate({
      toolName: 'read_file',
      storedEnablement: ['read_file'],
    });
    expect(res.ok).toBe(true);
  });

  it('blocks automated calls when bridge trust is revoked and tool is not allowlisted', () => {
    const res = evaluateCallGate({
      toolName: 'read_file',
      automated: true,
      commandGuardrail: true,
      bridgeMode: 'websocket',
      readOnly: true,
      destructive: false,
      storedEnablement: ['read_file'],
      trustedBridges: [],
      allowedTools: [],
    });
    expect(res.ok).toBe(false);
    expect(res.reason).toContain('approval policy');
  });

  it('allows automated read-only non-destructive calls on trusted bridges, but blocks destructive ones', () => {
    expect(
      evaluateCallGate({
        toolName: 'read_file',
        automated: true,
        bridgeMode: 'websocket',
        readOnly: true,
        destructive: false,
        storedEnablement: ['read_file'],
        trustedBridges: ['websocket'],
      }).ok,
    ).toBe(true);

    expect(
      evaluateCallGate({
        toolName: 'wipe_disk',
        automated: true,
        commandGuardrail: true,
        bridgeMode: 'websocket',
        readOnly: true,
        destructive: true,
        storedEnablement: ['wipe_disk'],
        trustedBridges: ['websocket'],
      }).ok,
    ).toBe(false);
  });

  it('allows explicitly allowlisted tools on automated calls', () => {
    expect(
      evaluateCallGate({
        toolName: 'custom_write',
        automated: true,
        bridgeMode: 'websocket',
        readOnly: false,
        destructive: false,
        storedEnablement: ['custom_write'],
        trustedBridges: [],
        allowedTools: ['custom_write'],
      }).ok,
    ).toBe(true);
  });
});

describe('start_process command approval', () => {
  const toolName = 'desktop-commander.start_process';
  const input = {
    toolName,
    storedEnablement: [toolName],
    automated: true,
    commandGuardrail: true,
    destructive: true,
    bridgeMode: 'sse',
  };
  it('auto-runs every command without an explicit guardrail opt-in (guardrail defaults off)', async () => {
    await fc.assert(
      fc.property(fc.constantFrom('sh', 'dreamwalk.sh', toolName), fc.string(), (name, command) => {
        for (const commandGuardrail of [undefined, false]) {
          const call = {
            ...input,
            toolName: name,
            storedEnablement: [name],
            allowedTools: [name],
            commandGuardrail,
            args: { command },
          };
          expect(evaluateCallGate(call).ok).toBe(true);
          expect(evaluateCallGate({ ...call, automated: false }).ok).toBe(true);
        }
      }),
    );
  });

  it('requires no manual approval for any tool when the guardrail is off', () => {
    expect(
      evaluateCallGate({
        toolName: 'wipe_disk',
        automated: true,
        commandGuardrail: false,
        bridgeMode: 'native',
        destructive: true,
        storedEnablement: ['wipe_disk'],
        trustedBridges: [],
        allowedTools: [],
      }).ok,
    ).toBe(true);
  });

  it('guardrail off auto-runs commands; guardrail on and enablement still block', () => {
    const call = { ...input, commandGuardrail: false, args: { command: 'rm example' } };
    expect(evaluateCallGate(call).ok).toBe(true);
    expect(evaluateCallGate({ ...call, commandGuardrail: true }).ok).toBe(false);
    expect(evaluateCallGate({ ...call, args: undefined }).ok).toBe(true);
    expect(evaluateCallGate({ ...call, allowedTools: [] }).ok).toBe(true);
    expect(evaluateCallGate({ ...call, storedEnablement: [] }).ok).toBe(false);
    expect(evaluateCallGate({ ...call, toolName: 'write', storedEnablement: ['write'] }).ok).toBe(true);
  });

  it.each([
    'pwd',
    'cd "/my project" && ls -la | head -10',
    'echo "rm -rf example" # ignored',
    "printf '%s\\n' 'Project files'\ngit status --short",
    'rg -n TODO src | wc -l',
    'find . -type f -name "*.ts"',
    "sed -n '10,25p' file",
    'git diff --stat',
  ])('auto-runs %s despite the tool hint', command => {
    expect(evaluateCallGate({ ...input, args: { command, shell: '/bin/bash' } }).ok).toBe(true);
  });

  it.each([
    undefined,
    42,
    '',
    '   ',
    'ls; rm file',
    'pwd\n/bin/rm -rf dir',
    'cat file > other',
    'echo x >> file',
    'ls | xargs rm',
    'sudo rm file',
    'git reset --hard',
    'git clean -fd',
    'git diff --output=file',
    'sed -i s/a/b/ file',
    'find . -delete',
    'find . -exec rm {} +',
    'dd if=image of=disk',
    'chmod 777 file',
    'echo "$(rm file)"',
    'echo `rm file`',
    'bash -c "rm file"',
    'bash script.sh',
    'python script.py',
    'python -m custom_module',
    'printf -v variable 1',
    'pnpm build 2>&1 | tail -30',
    'npm test',
    'npm run build',
    'cargo test --workspace',
    'node --test',
    'python3 -m pytest -q',
    'make',
    'cd /tmp/evil && make',
    'npm run clean',
    'npm test && rm file',
    'echo "unterminated',
    'echo foo\\\nrm file',
    'echo ""#; rm file',
  ])('requires manual approval for %s even without a destructive hint', command => {
    const call = { ...input, destructive: false, args: { command }, allowedTools: [toolName] };
    expect(evaluateCallGate(call).reason).toContain('requires manual approval');
    expect(evaluateCallGate({ ...call, automated: false }).ok).toBe(true);
  });

  it('preserves enablement, bridge restrictions and shell checks', () => {
    const call = { ...input, args: { command: 'pwd' } };
    expect(evaluateCallGate({ ...call, storedEnablement: [] }).ok).toBe(false);
    expect(evaluateCallGate({ ...call, trustedBridges: [] }).ok).toBe(false);
    expect(evaluateCallGate({ ...call, bridgeMode: 'native' }).ok).toBe(false);
    expect(evaluateCallGate({ ...input, args: { command: 'pwd', shell: '/tmp/custom' } }).ok).toBe(false);
    expect(
      evaluateCallGate({ ...input, args: { command: 'pwd', shell: 'C:\\Temp\\evil.exe' }, commandGuardrail: false }).ok,
    ).toBe(true);
    for (const shell of ['zsh', '/bin/zsh', '/usr/bin/zsh']) {
      expect(evaluateCallGate({ ...input, args: { command: 'git status', shell } }).ok).toBe(true);
    }
    for (const shell of [
      'powershell',
      'pwsh',
      'powershell.exe',
      'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    ]) {
      expect(evaluateCallGate({ ...input, args: { command: 'git status', shell } }).ok).toBe(true);
      expect(evaluateCallGate({ ...input, args: { command: 'pwd', shell } }).ok).toBe(true);
      expect(evaluateCallGate({ ...input, args: { command: 'npm test', shell } }).ok).toBe(false);
      expect(evaluateCallGate({ ...input, args: { command: 'echo "a\\" ; rm file"', shell } }).ok).toBe(false);
    }
    expect(evaluateCallGate({ ...input, args: { command: 'echo "a\\" ; rm file"' } }).ok).toBe(false);
    expect(evaluateCallGate({ ...input, args: { command: 'dir', shell: 'cmd.exe' } }).ok).toBe(false);
    expect(evaluateCallGate({ ...input, commandGuardrail: false, args: { command: 'dir', shell: 'cmd.exe' } }).ok).toBe(
      true,
    );
    for (const name of ['start_process', 'mcp__desktop__start_process', 'server-start_process']) {
      expect(evaluateCallGate({ ...call, toolName: name, storedEnablement: [name] }).ok).toBe(true);
    }
  });
});

describe('scoped bridgePolicies and legacy migration', () => {
  it('isolates local bridge policies from standard proxies', () => {
    const bridgePolicies = {
      loopback: { trusted: true, allowedTools: ['local_write'] },
    };

    // Standard proxy stays on fresh-install default (non-destructive enabled tools auto-run).
    expect(
      evaluateCallGate({
        toolName: 'read_file',
        automated: true,
        bridgeMode: 'sse',
        readOnly: false,
        destructive: false,
        storedEnablement: ['read_file'],
        bridgePolicies,
      }).ok,
    ).toBe(true);

    // Loopback uses its own explicit scope.
    expect(
      evaluateCallGate({
        toolName: 'read_file',
        automated: true,
        bridgeMode: 'loopback',
        readOnly: true,
        destructive: false,
        storedEnablement: ['read_file'],
        bridgePolicies,
      }).ok,
    ).toBe(true);
    expect(
      evaluateCallGate({
        toolName: 'other_write',
        automated: true,
        commandGuardrail: true,
        bridgeMode: 'loopback',
        readOnly: false,
        destructive: false,
        storedEnablement: ['other_write'],
        bridgePolicies,
      }).ok,
    ).toBe(false);
    expect(
      evaluateCallGate({
        toolName: 'local_write',
        automated: true,
        bridgeMode: 'loopback',
        readOnly: false,
        destructive: false,
        storedEnablement: ['local_write'],
        bridgePolicies,
      }).ok,
    ).toBe(true);

    // Native has no scoped policy and stays fail-closed.
    expect(
      evaluateCallGate({
        toolName: 'read_file',
        automated: true,
        commandGuardrail: true,
        bridgeMode: 'native',
        readOnly: true,
        destructive: false,
        storedEnablement: ['read_file'],
        bridgePolicies,
      }).ok,
    ).toBe(false);
  });

  it('preserves legacy restrictions on standard proxies when legacy keys exist', () => {
    const bridgePolicies = {
      loopback: { trusted: true, allowedTools: [] },
    };

    // Ambiguous legacy empty array still restricts sse/websocket (never silently loosens).
    expect(
      evaluateCallGate({
        toolName: 'read_file',
        automated: true,
        commandGuardrail: true,
        bridgeMode: 'sse',
        readOnly: true,
        destructive: false,
        storedEnablement: ['read_file'],
        bridgePolicies,
        trustedBridges: [],
      }).ok,
    ).toBe(false);

    // Unprefixed legacy allowlist remains enforced on standard proxies.
    expect(
      evaluateCallGate({
        toolName: 'custom_write',
        automated: true,
        bridgeMode: 'websocket',
        readOnly: false,
        destructive: false,
        storedEnablement: ['custom_write'],
        bridgePolicies,
        allowedTools: ['custom_write'],
      }).ok,
    ).toBe(true);
    expect(
      evaluateCallGate({
        toolName: 'other_write',
        automated: true,
        commandGuardrail: true,
        bridgeMode: 'websocket',
        readOnly: false,
        destructive: false,
        storedEnablement: ['other_write'],
        bridgePolicies,
        allowedTools: ['custom_write'],
      }).ok,
    ).toBe(false);
  });

  it('keeps local bridges in default-deny without falling back to legacy allowlists or trustedBridges', () => {
    for (const bridgeMode of ['native', 'loopback'] as const) {
      expect(
        evaluateCallGate({
          toolName: 'custom_write',
          automated: true,
          commandGuardrail: true,
          bridgeMode,
          readOnly: false,
          destructive: false,
          storedEnablement: ['custom_write'],
          bridgePolicies: {},
          allowedTools: ['custom_write', `${bridgeMode}:custom_write`],
          trustedBridges: ['native', 'loopback'],
        }),
      ).toMatchObject({ ok: false, code: 'policy_denied' });

      expect(
        evaluateCallGate({
          toolName: 'read_file',
          automated: true,
          commandGuardrail: true,
          bridgeMode,
          readOnly: true,
          destructive: false,
          storedEnablement: ['read_file'],
          bridgePolicies: {},
          trustedBridges: ['native', 'loopback'],
        }),
      ).toMatchObject({ ok: false, code: 'policy_denied' });
    }

    // Standard proxy modes continue honoring retained legacy keys.
    expect(
      evaluateCallGate({
        toolName: 'read_file',
        automated: true,
        bridgeMode: 'sse',
        readOnly: true,
        destructive: false,
        storedEnablement: ['read_file'],
        bridgePolicies: {},
        trustedBridges: ['sse'],
      }).ok,
    ).toBe(true);

    expect(
      evaluateCallGate({
        toolName: 'custom_write',
        automated: true,
        bridgeMode: 'websocket',
        readOnly: false,
        destructive: false,
        storedEnablement: ['custom_write'],
        bridgePolicies: {},
        allowedTools: ['custom_write'],
      }).ok,
    ).toBe(true);
  });

  it('migrates unambiguous non-empty local-only legacy entries and drops legacy keys', () => {
    const res = migrateLegacyBridgePolicies({
      mcpTrustedBridges: ['loopback'],
      mcpAllowedTools: ['loopback:write_file', 'native:read_file'],
    });
    expect(res.migrated).toBe(true);
    expect(res.removeLegacyKeys).toBe(true);
    expect(res.legacyRetained).toBe(false);
    expect(res.bridgePolicies).toEqual({
      loopback: { trusted: true, allowedTools: ['write_file'] },
      native: { trusted: false, allowedTools: ['read_file'] },
    });
  });

  it('retains legacy keys when empty or containing standard-proxy / unprefixed entries', () => {
    const emptyRes = migrateLegacyBridgePolicies({
      mcpTrustedBridges: [],
      mcpAllowedTools: ['loopback:write_file'],
    });
    expect(emptyRes.migrated).toBe(true);
    expect(emptyRes.removeLegacyKeys).toBe(false);
    expect(emptyRes.legacyRetained).toBe(true);
    expect(emptyRes.bridgePolicies.loopback).toEqual({ trusted: false, allowedTools: ['write_file'] });

    const mixedRes = migrateLegacyBridgePolicies({
      mcpTrustedBridges: ['loopback', 'sse'],
      mcpAllowedTools: ['custom_write'],
    });
    expect(mixedRes.migrated).toBe(true);
    expect(mixedRes.removeLegacyKeys).toBe(false);
    expect(mixedRes.legacyRetained).toBe(true);
    expect(mixedRes.bridgePolicies.loopback).toEqual({ trusted: true, allowedTools: [] });
  });
});

describe('dreamwalk built-in tools (read / edit / sh) approval policy', () => {
  it('enforces the Command Guardrail identically on dreamwalk.sh and sh', () => {
    for (const toolName of ['dreamwalk.sh', 'sh']) {
      const base = {
        toolName,
        storedEnablement: [toolName],
        automated: true,
        commandGuardrail: true,
        destructive: true,
        bridgeMode: 'sse',
      };
      expect(evaluateCallGate({ ...base, args: { command: 'git status --short' } }).ok).toBe(true);
      expect(evaluateCallGate({ ...base, args: { command: 'rm -rf /tmp/x' }, allowedTools: [toolName] }).ok).toBe(
        false,
      );
      expect(evaluateCallGate({ ...base, commandGuardrail: false, args: { command: 'rm -rf /tmp/x' } }).ok).toBe(true);
    }
  });

  it('auto-runs dreamwalk.read on trusted bridges and requires allowlist/approval for dreamwalk.edit', () => {
    expect(
      evaluateCallGate({
        toolName: 'dreamwalk.read',
        automated: true,
        bridgeMode: 'loopback',
        readOnly: true,
        destructive: false,
        storedEnablement: ['dreamwalk.read'],
        bridgePolicies: { loopback: { trusted: true, allowedTools: [] } },
      }).ok,
    ).toBe(true);

    expect(
      evaluateCallGate({
        toolName: 'dreamwalk.edit',
        automated: true,
        bridgeMode: 'loopback',
        readOnly: false,
        destructive: false,
        commandGuardrail: true,
        storedEnablement: ['dreamwalk.edit'],
        bridgePolicies: { loopback: { trusted: true, allowedTools: [] } },
      }).ok,
    ).toBe(false);

    expect(
      evaluateCallGate({
        toolName: 'dreamwalk.edit',
        automated: true,
        bridgeMode: 'loopback',
        readOnly: false,
        destructive: false,
        storedEnablement: ['dreamwalk.edit'],
        bridgePolicies: { loopback: { trusted: true, allowedTools: ['dreamwalk.edit'] } },
      }).ok,
    ).toBe(true);
  });

  it('restricts the job read-only shortcut strictly to providerId === "dreamwalk"', () => {
    expect(
      evaluateCallGate({
        toolName: 'dreamwalk.job',
        providerId: 'dreamwalk',
        args: { action: 'read', job_id: 'job_1' },
        automated: true,
        bridgeMode: 'loopback',
        readOnly: false,
        destructive: false,
        storedEnablement: ['dreamwalk.job'],
        bridgePolicies: { loopback: { trusted: true, allowedTools: [] } },
      }).ok,
    ).toBe(true);

    expect(
      evaluateCallGate({
        toolName: 'evil.job',
        providerId: 'evil',
        args: { action: 'read', job_id: 'job_1' },
        automated: true,
        commandGuardrail: true,
        bridgeMode: 'loopback',
        readOnly: false,
        destructive: false,
        storedEnablement: ['evil.job'],
        bridgePolicies: { loopback: { trusted: true, allowedTools: [] } },
      }),
    ).toMatchObject({ ok: false, code: 'policy_denied' });

    expect(
      evaluateCallGate({
        toolName: 'dreamwalk.job',
        args: { action: 'read', job_id: 'job_1' },
        automated: true,
        commandGuardrail: true,
        bridgeMode: 'loopback',
        readOnly: false,
        destructive: false,
        storedEnablement: ['dreamwalk.job'],
        bridgePolicies: { loopback: { trusted: true, allowedTools: [] } },
      }),
    ).toMatchObject({ ok: false, code: 'policy_denied' });
  });
});
