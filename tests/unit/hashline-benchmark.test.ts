import { describe, expect, it } from 'vitest';

interface BenchmarkModeResult {
  chars: number;
  succeeded: boolean;
  errorCode?: string;
}

interface BenchmarkTaskResult {
  id: string;
  verified: boolean;
  exact?: BenchmarkModeResult & { content?: string };
  hashline?: BenchmarkModeResult & { content?: string };
  baseline?: BenchmarkModeResult & { content?: string };
}

interface BenchmarkSummary {
  totalExactChars: number;
  totalHashlineChars: number;
  charSavingsPct: number;
}

interface BenchmarkReport {
  tasks: BenchmarkTaskResult[];
  summary: BenchmarkSummary;
  markdown: string;
}

interface BenchmarkModule {
  BENCHMARK_TASKS: ReadonlyArray<{ id: string } | string>;
  runHashlineBenchmark: () => Promise<BenchmarkReport>;
  formatBenchmarkMarkdown: (report: BenchmarkReport) => string;
}

const BENCHMARK_MODULE_PATH = '../../scripts/benchmark-hashline.mjs';

const EXPECTED_TASK_IDS = [
  'unique_variable',
  'repeated_statements',
  'delete_100_lines',
  'five_distant_regions',
  'deeply_nested',
  'concurrent_modification',
  'create_new_file',
  'append_plain_text',
] as const;

async function loadBenchmark(): Promise<BenchmarkModule> {
  return (await import(BENCHMARK_MODULE_PATH)) as BenchmarkModule;
}

describe('Section 7 Hashline benchmark harness', () => {
  it('exposes all 8 required benchmark tasks in BENCHMARK_TASKS', async () => {
    const mod = await loadBenchmark();
    const ids = mod.BENCHMARK_TASKS.map(entry => (typeof entry === 'string' ? entry : entry.id));
    for (const id of EXPECTED_TASK_IDS) {
      expect(ids).toContain(id);
    }
    expect(ids).toHaveLength(EXPECTED_TASK_IDS.length);
  });

  it('runs all 8 tasks with verified outcomes, accurate summary totals, and Markdown output', async () => {
    const mod = await loadBenchmark();
    const report = await mod.runHashlineBenchmark();

    expect(report.tasks).toHaveLength(EXPECTED_TASK_IDS.length);
    const byId = new Map(report.tasks.map(task => [task.id, task]));
    for (const id of EXPECTED_TASK_IDS) {
      const task = byId.get(id);
      expect(task, `missing task ${id}`).toBeDefined();
      expect(task?.verified, `task ${id} not verified`).toBe(true);
    }

    const uniqueVar = byId.get('unique_variable')!;
    expect(uniqueVar.exact?.succeeded).toBe(true);
    expect(uniqueVar.hashline?.succeeded).toBe(true);
    expect(uniqueVar.exact?.content).toBe(uniqueVar.hashline?.content);
    expect(uniqueVar.exact!.chars).toBeLessThanOrEqual(uniqueVar.hashline!.chars);

    for (const id of ['repeated_statements', 'delete_100_lines', 'five_distant_regions', 'deeply_nested'] as const) {
      const task = byId.get(id)!;
      expect(task.exact?.succeeded).toBe(true);
      expect(task.hashline?.succeeded).toBe(true);
      expect(task.exact?.content).toBe(task.hashline?.content);
      expect(task.hashline!.chars).toBeLessThan(task.exact!.chars);
    }

    const del100 = byId.get('delete_100_lines')!;
    expect((del100.exact!.chars - del100.hashline!.chars) / del100.exact!.chars).toBeGreaterThan(0.8);

    const concurrent = byId.get('concurrent_modification')!;
    expect(concurrent.hashline?.succeeded).toBe(false);
    expect(concurrent.hashline?.errorCode).toBe('EDIT_STALE_SNAPSHOT');

    for (const id of ['create_new_file', 'append_plain_text'] as const) {
      const task = byId.get(id)!;
      expect(task.verified).toBe(true);
      expect(task.baseline?.succeeded ?? task.exact?.succeeded).toBe(true);
    }

    const summedExact = report.tasks.reduce((sum, task) => sum + (task.exact?.chars ?? 0), 0);
    const summedHashline = report.tasks.reduce((sum, task) => sum + (task.hashline?.chars ?? 0), 0);
    expect(report.summary.totalExactChars).toBe(summedExact);
    expect(report.summary.totalHashlineChars).toBe(summedHashline);
    const expectedPct = summedExact > 0 ? ((summedExact - summedHashline) / summedExact) * 100 : 0;
    expect(report.summary.charSavingsPct).toBeCloseTo(expectedPct, 1);

    const md = mod.formatBenchmarkMarkdown(report);
    expect(md).toContain('|');
    for (const id of EXPECTED_TASK_IDS) {
      expect(md).toContain(id);
    }
    expect(md).toMatch(/total/i);
    expect(report.markdown).toBe(md);
  });
});
