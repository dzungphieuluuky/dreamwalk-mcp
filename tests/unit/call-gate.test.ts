import { describe, expect, it } from 'vitest';
import { evaluateCallGate } from '../../chrome-extension/src/background/callGate';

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
