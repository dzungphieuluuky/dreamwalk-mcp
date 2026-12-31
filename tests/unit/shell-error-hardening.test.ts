import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import * as builtinTools from '../../scripts/proxy/builtin-tools.mjs';
import * as dashboardModel from '../../scripts/proxy/dashboard/dashboard-model.mjs';

type ClassifyFn = (
  command: string,
  exitCode: number | null,
  signal?: string | null,
  timedOut?: boolean,
) => { isError: boolean; errorClass: string };

const classifyShellExit = (builtinTools as unknown as { classifyShellExit?: ClassifyFn }).classifyShellExit;
const NONINTERACTIVE_SHELL_ENV = (builtinTools as unknown as { NONINTERACTIVE_SHELL_ENV?: Record<string, string> })
  .NONINTERACTIVE_SHELL_ENV;

const DIAGNOSTIC_CMDS = ['grep', 'rg', 'egrep', 'fgrep', 'git grep', 'find', 'diff', 'git diff', 'test', '['];
const REAL_CMDS = ['node', 'npm', 'python3', 'cargo', 'vitest', 'sh', 'bash', 'cat'];

describe('Step 1 & 2 hardening invariants (fast-check)', () => {
  it('exposes NONINTERACTIVE_SHELL_ENV defaults via spawn env without secrets', () => {
    expect(NONINTERACTIVE_SHELL_ENV).toBeDefined();
    expect(NONINTERACTIVE_SHELL_ENV).toMatchObject({
      CI: 'true',
      PAGER: 'cat',
      GIT_PAGER: 'cat',
      GIT_EDITOR: 'true',
      GIT_TERMINAL_PROMPT: '0',
      DEBIAN_FRONTEND: 'noninteractive',
      NO_COLOR: '1',
    });
    const env = builtinTools.sanitizeShellEnv({
      PATH: '/usr/bin',
      OPENAI_API_KEY: 'sk-secret-value-12345678901234567890',
    });
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.CI).toBe('true');
    expect(env.GIT_PAGER).toBe('cat');
  });

  it('property: classifyShellExit is total and never masks timeout, signal, or exit >= 2', () => {
    expect(typeof classifyShellExit).toBe('function');
    const allClasses = new Set([
      'ok',
      'diagnostic_exit',
      'timeout',
      'signal',
      'not_found',
      'permission_denied',
      'nonzero_exit',
    ]);

    fc.assert(
      fc.property(
        fc.string(),
        fc.option(fc.integer({ min: -1, max: 255 }), { nil: null }),
        fc.option(fc.constantFrom('SIGTERM', 'SIGKILL', 'SIGINT'), { nil: null }),
        fc.boolean(),
        (cmd, exitCode, signal, timedOut) => {
          const res = classifyShellExit!(cmd, exitCode, signal, timedOut);
          expect(allClasses.has(res.errorClass)).toBe(true);
          if (timedOut) {
            expect(res.isError).toBe(true);
            expect(res.errorClass).toBe('timeout');
          } else if (signal !== null) {
            expect(res.isError).toBe(true);
            expect(res.errorClass).toBe('signal');
          } else if (exitCode === 0) {
            expect(res.isError).toBe(false);
            expect(res.errorClass).toBe('ok');
          } else if (exitCode === 127) {
            expect(res.isError).toBe(true);
            expect(res.errorClass).toBe('not_found');
          } else if (exitCode === 126) {
            expect(res.isError).toBe(true);
            expect(res.errorClass).toBe('permission_denied');
          } else if (exitCode !== null && exitCode >= 2) {
            expect(res.isError).toBe(true);
            expect(res.errorClass).toBe('nonzero_exit');
          }
        },
      ),
      { numRuns: 200 },
    );
  });

  it('property: diagnostic exit-1 commands return isError=false while real commands return isError=true', () => {
    expect(typeof classifyShellExit).toBe('function');
    fc.assert(
      fc.property(fc.constantFrom(...DIAGNOSTIC_CMDS), fc.stringMatching(/^[a-zA-Z0-9_./-]{0,16}$/), (cmd, arg) => {
        const res = classifyShellExit!(`${cmd} ${arg}`, 1, null, false);
        expect(res).toEqual({ isError: false, errorClass: 'diagnostic_exit' });
      }),
      { numRuns: 50 },
    );
    fc.assert(
      fc.property(fc.constantFrom(...REAL_CMDS), fc.stringMatching(/^[a-zA-Z0-9_./-]{0,16}$/), (cmd, arg) => {
        const res = classifyShellExit!(`${cmd} ${arg}`, 1, null, false);
        expect(res).toEqual({ isError: true, errorClass: 'nonzero_exit' });
      }),
      { numRuns: 50 },
    );
  });

  it('property: runSh returns structured errorClass for real shell exits', async () => {
    const okRes = (await builtinTools.executeBuiltinTool('sh', { command: 'true' })) as {
      isError?: boolean;
      structuredContent?: Record<string, unknown>;
    };
    expect(okRes.isError).toBeFalsy();
    expect(okRes.structuredContent?.errorClass).toBe('ok');

    const grepMiss = (await builtinTools.executeBuiltinTool('sh', {
      command: 'grep -q __no_match_zzz__ package.json',
    })) as { isError?: boolean; structuredContent?: Record<string, unknown> };
    expect(grepMiss.isError).toBeFalsy();
    expect(grepMiss.structuredContent?.exitCode).toBe(1);
    expect(grepMiss.structuredContent?.errorClass).toBe('diagnostic_exit');

    const notFound = (await builtinTools.executeBuiltinTool('sh', {
      command: '__dreamwalk_missing_bin_xyz__',
    })) as { isError?: boolean; structuredContent?: Record<string, unknown> };
    expect(notFound.isError).toBe(true);
    expect(notFound.structuredContent?.exitCode).toBe(127);
    expect(notFound.structuredContent?.errorClass).toBe('not_found');
  });

  it('property: dashboard session error rate is invariant to added non-tool requests (pings)', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 500 }),
        fc.integer({ min: 0, max: 100 }),
        fc.integer({ min: 0, max: 10_000 }),
        (toolCalls, rawErrs, extraPings) => {
          const toolErrors = Math.min(toolCalls, rawErrs);
          const baseSnap = {
            totals: {
              requests: toolCalls,
              errors: toolErrors,
              toolCalls,
              toolErrors,
              rpcErrors: 0,
              httpErrors: 0,
            },
            tools: [],
            upstreams: [],
          };
          const paddedSnap = {
            ...baseSnap,
            totals: {
              ...baseSnap.totals,
              requests: toolCalls + extraPings,
            },
          };

          const baseText = dashboardModel.formatKpiTooltip('errorRate', baseSnap, {
            window: 'session',
            current: baseSnap.totals,
          });
          const paddedText = dashboardModel.formatKpiTooltip('errorRate', paddedSnap, {
            window: 'session',
            current: paddedSnap.totals,
          });

          const basePct = dashboardModel.formatHonestPercent(toolErrors, toolCalls).text;
          expect(baseText).toContain(basePct);
          expect(paddedText).toContain(basePct);
        },
      ),
      { numRuns: 100 },
    );
  });

  it('aggregates errorClass counts and toolErrorRate in metrics.mjs without counting diagnostic_exit as toolError', async () => {
    const { createMetricsCollector } = await import('../../scripts/proxy/metrics.mjs');
    const collector = createMetricsCollector({ now: () => 1_000_000 });
    try {
      const okEv = collector.onRpcEnd({
        method: 'tools/call',
        name: 'dreamwalk.sh',
        durationMs: 12,
        response: { result: { structuredContent: { errorClass: 'ok' } } },
      });
      expect(okEv.errorClass).toBe('ok');

      const diagEv = collector.onRpcEnd({
        method: 'tools/call',
        name: 'dreamwalk.sh',
        durationMs: 18,
        response: { result: { isError: false, structuredContent: { errorClass: 'diagnostic_exit', exitCode: 1 } } },
      });
      expect(diagEv.status).toBe('ok');
      expect(diagEv.errorClass).toBe('diagnostic_exit');

      collector.onRpcEnd({
        method: 'tools/call',
        name: 'dreamwalk.sh',
        durationMs: 99,
        response: { result: { isError: true, structuredContent: { errorClass: 'not_found', exitCode: 127 } } },
      });

      collector.onRpcEnd({
        method: 'ping',
        name: 'ping',
        durationMs: 1,
        response: { result: {} },
      });

      const snap = collector.snapshot();
      expect(snap.totals.toolCalls).toBe(3);
      expect(snap.totals.toolErrors).toBe(1);
      expect(snap.totals.errorClasses).toEqual({ diagnostic_exit: 1, not_found: 1 });
      expect(snap.totals.toolErrorRate).toBeCloseTo(1 / 3, 5);
      expect(snap.totals.errorRate).toBeCloseTo(1 / 4, 5);

      collector.reset();
      expect(collector.snapshot().totals.errorClasses).toEqual({});
      expect(collector.snapshot().totals.toolErrorRate).toBe(0);
    } finally {
      collector.close();
    }
  });
});
