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

  it('enforces enablement and bridge restrictions without legacy Bash regex heuristics', () => {
    const call = { ...input, args: { command: 'pwd' } };
    expect(evaluateCallGate({ ...call, storedEnablement: [] }).ok).toBe(false);
    expect(evaluateCallGate({ ...call, bridgeMode: 'native' }).ok).toBe(false);
    expect(evaluateCallGate({ ...call, commandGuardrail: false }).ok).toBe(true);
    expect(
      evaluateCallGate({ ...call, toolName: 'write', storedEnablement: ['write'], destructive: false, readOnly: true })
        .ok,
    ).toBe(true);
    for (const name of ['start_process', 'mcp__desktop__start_process', 'server-start_process']) {
      expect(evaluateCallGate({ ...call, toolName: name, storedEnablement: [name], commandGuardrail: false }).ok).toBe(
        true,
      );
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
  it('relies on enablement and bridge policy instead of legacy Bash regex heuristics on dreamwalk.sh and sh', () => {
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
      expect(evaluateCallGate({ ...base, args: { command: 'rm -rf /tmp/x' }, allowedTools: [toolName] }).ok).toBe(true);
      expect(evaluateCallGate({ ...base, storedEnablement: [], args: { command: 'rm -rf /tmp/x' } }).ok).toBe(false);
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

  it('returns tool_unavailable when a non-browser tool is missing from availableTools, and tool_disabled when present but unchecked', () => {
    const outdatedProxyTools = [
      'dreamwalk.read',
      'dreamwalk.edit',
      'dreamwalk.search',
      'dreamwalk.sh',
      'dreamwalk.job',
    ];

    const missingRun = evaluateCallGate({
      toolName: 'dreamwalk.run',
      storedEnablement: outdatedProxyTools,
      availableTools: outdatedProxyTools,
    });
    expect(missingRun).toEqual({
      ok: false,
      code: 'tool_unavailable',
      reason:
        'Tool "dreamwalk.run" is not exposed by the connected MCP proxy. Upgrade or restart your local Dreamwalk proxy (and ensure --no-code-mode is not set).',
    });

    const missingOther = evaluateCallGate({
      toolName: 'sample.nonexistent',
      storedEnablement: outdatedProxyTools,
      availableTools: outdatedProxyTools,
    });
    expect(missingOther).toEqual({
      ok: false,
      code: 'tool_unavailable',
      reason: 'Tool "sample.nonexistent" is not exposed by the connected MCP server.',
    });

    const disabledButPresent = evaluateCallGate({
      toolName: 'dreamwalk.sh',
      storedEnablement: ['dreamwalk.read'],
      availableTools: outdatedProxyTools,
    });
    expect(disabledButPresent).toEqual({
      ok: false,
      code: 'tool_disabled',
      reason: 'Tool "dreamwalk.sh" is disabled. Enable it in the Dreamwalk sidebar before calling.',
    });

    // Local browser tools are virtual and bypass availableTools check.
    const virtualBrowser = evaluateCallGate({
      toolName: 'browser_list_tabs',
      storedEnablement: ['browser_list_tabs'],
      availableTools: outdatedProxyTools,
    });
    expect(virtualBrowser.ok).toBe(true);

    // Empty/omitted availableTools falls back to tool_disabled (no false unavailable).
    const emptyAvailable = evaluateCallGate({
      toolName: 'dreamwalk.run',
      storedEnablement: [],
      availableTools: [],
    });
    expect(emptyAvailable.code).toBe('tool_disabled');
  });
});
