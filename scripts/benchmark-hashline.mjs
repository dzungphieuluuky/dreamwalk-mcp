// Empirical Section 7 benchmark comparing @@DW_CALL payloads for exact-text vs Hashline edits.
// Usage: node scripts/benchmark-hashline.mjs
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { executeBuiltinTool } from './proxy/builtin-tools.mjs';

const BENCH_TOKEN = 'B7K9M2';

export const BENCHMARK_TASKS = Object.freeze([
  {
    id: 'unique_variable',
    label: 'Unique variable rename',
    kind: 'edit_pair',
  },
  {
    id: 'repeated_statements',
    label: 'Repeated statements (target #7 of 12)',
    kind: 'edit_pair',
  },
  {
    id: 'delete_100_lines',
    label: 'Delete 100-line deprecated block',
    kind: 'edit_pair',
  },
  {
    id: 'five_distant_regions',
    label: 'Five distant edits in one file',
    kind: 'edit_pair',
  },
  {
    id: 'deeply_nested',
    label: 'Deeply nested branch edit',
    kind: 'edit_pair',
  },
  {
    id: 'concurrent_modification',
    label: 'Concurrent external modification',
    kind: 'conflict',
  },
  {
    id: 'create_new_file',
    label: 'Create new file (write mode)',
    kind: 'baseline',
  },
  {
    id: 'append_plain_text',
    label: 'Append plain text (append mode)',
    kind: 'baseline',
  },
]);

function formatDwCall(header, parts = []) {
  const lines = [`@@DW_CALL ${BENCH_TOKEN} ${JSON.stringify(header)}`];
  for (const [name, body] of parts) {
    lines.push(`@@DW_PART ${BENCH_TOKEN} ${name}`, body);
  }
  lines.push(`@@DW_END ${BENCH_TOKEN} ${header.id}`);
  return lines.join('\n');
}

function extractSnapshot(readResult) {
  if (readResult?.isError) {
    throw new Error(`Hashline read failed: ${readResult.content?.[0]?.text ?? 'unknown error'}`);
  }
  const text = readResult?.content?.[0]?.text ?? '';
  const match = text.match(/#([A-F0-9]{12}) /);
  if (!match) {
    throw new Error(`Snapshot tag missing from hashline read output:\n${text}`);
  }
  return match[1];
}

async function runEditPair({
  id,
  label,
  displayPath,
  initial,
  exactArgs,
  exactEnvelope,
  buildHashline,
  expected,
  dir,
}) {
  const exactFile = join(dir, `${id}-exact.ts`);
  const hashFile = join(dir, `${id}-hashline.ts`);
  await writeFile(exactFile, initial, 'utf8');
  await writeFile(hashFile, initial, 'utf8');

  const exactRes = await executeBuiltinTool('edit', { path: exactFile, ...exactArgs });
  const exactContent = await readFile(exactFile, 'utf8');
  const exactSucceeded = !exactRes?.isError && exactContent === expected;

  const readRes = await executeBuiltinTool('read', { path: hashFile, hashline: true });
  const snapshot = extractSnapshot(readRes);
  const { patch, args: extraHashArgs = {} } = buildHashline(snapshot);
  const hashEnvelope = formatDwCall(
    { id: 2, tool: 'dreamwalk.edit', path: displayPath, mode: 'hashline', snapshot, ...extraHashArgs },
    [['patch', patch]],
  );
  const hashRes = await executeBuiltinTool('edit', {
    path: hashFile,
    mode: 'hashline',
    snapshot,
    patch,
    ...extraHashArgs,
  });
  const hashContent = await readFile(hashFile, 'utf8');
  const hashSucceeded = !hashRes?.isError && hashContent === expected;

  return {
    id,
    label,
    verified: exactSucceeded && hashSucceeded && exactContent === hashContent,
    exact: {
      chars: exactEnvelope.length,
      succeeded: exactSucceeded,
      ...(exactRes?.structuredContent?.code ? { errorCode: exactRes.structuredContent.code } : {}),
      content: exactContent,
    },
    hashline: {
      chars: hashEnvelope.length,
      succeeded: hashSucceeded,
      ...(hashRes?.structuredContent?.code ? { errorCode: hashRes.structuredContent.code } : {}),
      content: hashContent,
    },
  };
}

function buildRepeatedStatementsFixture() {
  const blocks = [];
  for (let i = 1; i <= 12; i++) {
    blocks.push(
      `export function step${i}(ctx: Context): void {`,
      `  validateStep(${i}, ctx);`,
      `  recordMetric('step', 'ok');`,
      `}`,
      '',
    );
  }
  const initial = blocks.join('\n');
  const targetLine = (7 - 1) * 5 + 3; // 1-indexed line of recordMetric inside step7
  const oldText = [
    `export function step7(ctx: Context): void {`,
    `  validateStep(7, ctx);`,
    `  recordMetric('step', 'ok');`,
    `}`,
  ].join('\n');
  const newText = [
    `export function step7(ctx: Context): void {`,
    `  validateStep(7, ctx);`,
    `  recordMetric('step', 'updated');`,
    `}`,
  ].join('\n');
  const expected = initial.replace(oldText, newText);
  return { initial, targetLine, oldText, newText, expected };
}

function buildDelete100LinesFixture() {
  const header = Array.from({ length: 8 }, (_, i) => `export const headerLine${i + 1} = ${i + 1};`);
  const deprecated = Array.from(
    { length: 100 },
    (_, i) => `  legacyRegistry.register('entry_${String(i + 1).padStart(3, '0')}', handler${i + 1});`,
  );
  const footer = Array.from({ length: 6 }, (_, i) => `export const footerLine${i + 1} = ${i + 1};`);
  const initial = [...header, ...deprecated, ...footer].join('\n') + '\n';
  const expected = [...header, ...footer].join('\n') + '\n';
  return {
    initial,
    oldText: deprecated.join('\n') + '\n',
    startLine: header.length + 1,
    endLine: header.length + deprecated.length,
    expected,
  };
}

function buildFiveDistantRegionsFixture() {
  const lines = [];
  const targets = [5, 30, 55, 80, 105];
  for (let i = 1; i <= 120; i++) {
    if (targets.includes(i)) {
      lines.push(`  const statusFlag = 'pending';`);
    } else if (i % 5 === 4) {
      lines.push(`  // section marker ${Math.ceil(i / 5)}`);
    } else {
      lines.push(`  computeStep(${i});`);
    }
  }
  const initial = lines.join('\n') + '\n';
  const edits = targets.map(lineNum => ({
    old: `${lines[lineNum - 2]}\n${lines[lineNum - 1]}\n${lines[lineNum]}`,
    new: `${lines[lineNum - 2]}\n  const statusFlag = 'done';\n${lines[lineNum]}`,
  }));
  const expectedLines = [...lines];
  for (const lineNum of targets) {
    expectedLines[lineNum - 1] = `  const statusFlag = 'done';`;
  }
  const patch = targets.map(lineNum => `PUT ${lineNum}.=${lineNum}:\n+  const statusFlag = 'done';`).join('\n');
  return { initial, edits, patch, expected: expectedLines.join('\n') + '\n' };
}

function buildDeeplyNestedFixture() {
  const buildBranch = (name, value) => [
    `  if (route === '${name}') {`,
    `    for (const batch of batches) {`,
    `      if (batch.enabled) {`,
    `        for (const item of batch.items) {`,
    `          if (item.ready) {`,
    `            const payload = formatRecord(item, { mode: '${value}' });`,
    `            dispatch(payload);`,
    `          }`,
    `        }`,
    `      }`,
    `    }`,
    `  }`,
  ];
  const initialLines = [
    `export function routeBatches(route: string, batches: Batch[]): void {`,
    ...buildBranch('alpha', 'standard'),
    ...buildBranch('beta', 'standard'),
    `}`,
  ];
  const initial = initialLines.join('\n') + '\n';
  // Inside 'beta' branch: line 1 (fn) + 12 (alpha) + 6 (mode line inside beta) = line 19.
  const targetLine = 19;
  const oldText = buildBranch('beta', 'standard').slice(0, 7).join('\n');
  const newText = oldText.replace(`mode: 'standard'`, `mode: 'priority'`);
  const expected = initial.replace(oldText, newText);
  return { initial, targetLine, oldText, newText, expected };
}

async function runConcurrentModificationTask(dir) {
  const id = 'concurrent_modification';
  const label = 'Concurrent external modification';
  const displayPath = 'src/config.ts';
  const initial = [
    `export const config = {`,
    `  timeout: 3000,`,
    `  retries: 3,`,
    `  endpoint: 'https://api.example.com',`,
    `};`,
    '',
  ].join('\n');
  const external = initial.replace('retries: 3,', 'retries: 5,');

  const exactFile = join(dir, `${id}-exact.ts`);
  const hashFile = join(dir, `${id}-hashline.ts`);
  await writeFile(exactFile, initial, 'utf8');
  await writeFile(hashFile, initial, 'utf8');

  // Hashline takes a snapshot before the external edit happens.
  const readRes = await executeBuiltinTool('read', { path: hashFile, hashline: true });
  const snapshot = extractSnapshot(readRes);

  // External process modifies an unrelated line in both files.
  await writeFile(exactFile, external, 'utf8');
  await writeFile(hashFile, external, 'utf8');

  const exactOld = '  timeout: 3000,';
  const exactNew = '  timeout: 5000,';
  const exactEnvelope = formatDwCall({ id: 2, tool: 'dreamwalk.edit', path: displayPath }, [
    ['old', exactOld],
    ['new', exactNew],
  ]);
  const exactRes = await executeBuiltinTool('edit', { path: exactFile, old: exactOld, new: exactNew });
  const exactContent = await readFile(exactFile, 'utf8');

  const patch = 'PUT 2.=2:\n+  timeout: 5000,';
  const hashEnvelope = formatDwCall({ id: 2, tool: 'dreamwalk.edit', path: displayPath, mode: 'hashline', snapshot }, [
    ['patch', patch],
  ]);
  const hashRes = await executeBuiltinTool('edit', { path: hashFile, mode: 'hashline', snapshot, patch });
  const hashContent = await readFile(hashFile, 'utf8');
  const hashErrorCode = hashRes?.structuredContent?.code;

  return {
    id,
    label,
    verified:
      hashRes?.isError === true &&
      hashErrorCode === 'EDIT_STALE_SNAPSHOT' &&
      hashContent === external &&
      !exactRes?.isError,
    exact: {
      chars: exactEnvelope.length,
      succeeded: !exactRes?.isError,
      ...(exactRes?.structuredContent?.code ? { errorCode: exactRes.structuredContent.code } : {}),
      content: exactContent,
    },
    hashline: {
      chars: hashEnvelope.length,
      succeeded: !hashRes?.isError,
      ...(hashErrorCode ? { errorCode: hashErrorCode } : {}),
      content: hashContent,
    },
  };
}

async function runCreateNewFileTask(dir) {
  const id = 'create_new_file';
  const label = 'Create new file (write mode)';
  const displayPath = 'src/generated.ts';
  const filePath = join(dir, `${id}.ts`);
  const content = [`export const GENERATED_VERSION = 1;`, `export const label = 'ok';`, ''].join('\n');
  const envelope = formatDwCall({ id: 1, tool: 'dreamwalk.edit', path: displayPath, mode: 'write' }, [
    ['content', content],
  ]);
  const res = await executeBuiltinTool('edit', { path: filePath, mode: 'write', content });
  const actual = await readFile(filePath, 'utf8').catch(() => '');
  const succeeded = !res?.isError && actual === content;
  return {
    id,
    label,
    verified: succeeded,
    baseline: {
      chars: envelope.length,
      succeeded,
      content: actual,
    },
  };
}

async function runAppendPlainTextTask(dir) {
  const id = 'append_plain_text';
  const label = 'Append plain text (append mode)';
  const displayPath = 'notes.log';
  const filePath = join(dir, `${id}.log`);
  const initial = '2026-12-26 start\n';
  const addition = '2026-12-26 done\n';
  await writeFile(filePath, initial, 'utf8');
  const envelope = formatDwCall({ id: 1, tool: 'dreamwalk.edit', path: displayPath, mode: 'append' }, [
    ['content', addition],
  ]);
  const res = await executeBuiltinTool('edit', { path: filePath, mode: 'append', content: addition });
  const actual = await readFile(filePath, 'utf8').catch(() => '');
  const succeeded = !res?.isError && actual === initial + addition;
  return {
    id,
    label,
    verified: succeeded,
    baseline: {
      chars: envelope.length,
      succeeded,
      content: actual,
    },
  };
}

function formatSavings(exactChars, hashlineChars) {
  if (!exactChars) return 'N/A';
  const pct = ((exactChars - hashlineChars) / exactChars) * 100;
  return `${pct >= 0 ? '' : '+'}${Math.abs(pct).toFixed(1)}%${pct >= 0 ? ' saved' : ' larger'}`;
}

export function formatBenchmarkMarkdown(report) {
  const lines = [
    '| Task ID | Exact Chars | Hashline Chars | Baseline Chars | Delta | Outcome | Verified |',
    '| --- | ---: | ---: | ---: | ---: | --- | :---: |',
  ];

  for (const task of report.tasks) {
    const exactCell = task.exact ? String(task.exact.chars) : '—';
    const hashCell = task.hashline ? String(task.hashline.chars) : '—';
    const baseCell = task.baseline ? String(task.baseline.chars) : '—';
    const deltaCell = task.exact && task.hashline ? formatSavings(task.exact.chars, task.hashline.chars) : '—';
    let outcome = 'ok';
    if (task.id === 'concurrent_modification') {
      outcome = `exact=${task.exact?.succeeded ? 'overwrote' : 'failed'}, hashline=${task.hashline?.errorCode ?? (task.hashline?.succeeded ? 'ok' : 'failed')}`;
    } else if (task.baseline) {
      outcome = task.baseline.succeeded ? 'baseline ok' : 'baseline failed';
    } else if (!task.exact?.succeeded || !task.hashline?.succeeded) {
      outcome = `exact=${task.exact?.succeeded}, hashline=${task.hashline?.succeeded}`;
    }
    lines.push(
      `| \`${task.id}\` | ${exactCell} | ${hashCell} | ${baseCell} | ${deltaCell} | ${outcome} | ${task.verified ? 'yes' : 'no'} |`,
    );
  }

  lines.push(
    `| **Total** | **${report.summary.totalExactChars}** | **${report.summary.totalHashlineChars}** | — | **${report.summary.charSavingsPct.toFixed(1)}% saved** | — | ${report.tasks.every(t => t.verified) ? '**yes**' : '**no**'} |`,
  );

  return lines.join('\n');
}

export async function runHashlineBenchmark() {
  const dir = await mkdtemp(join(tmpdir(), 'dw-hashline-bench-'));
  try {
    const uniqueInitial = [
      `export const serviceName = 'billing';`,
      `const retryLimit = 3;`,
      `export function getRetryLimit(): number { return retryLimit; }`,
      '',
    ].join('\n');
    const uniqueOld = 'const retryLimit = 3;';
    const uniqueNew = 'const retryLimit = 5;';

    const repeated = buildRepeatedStatementsFixture();
    const del100 = buildDelete100LinesFixture();
    const five = buildFiveDistantRegionsFixture();
    const nested = buildDeeplyNestedFixture();

    const tasks = [
      await runEditPair({
        id: 'unique_variable',
        label: 'Unique variable rename',
        displayPath: 'src/retry.ts',
        initial: uniqueInitial,
        exactArgs: { old: uniqueOld, new: uniqueNew },
        exactEnvelope: formatDwCall({ id: 2, tool: 'dreamwalk.edit', path: 'src/retry.ts' }, [
          ['old', uniqueOld],
          ['new', uniqueNew],
        ]),
        buildHashline: () => ({ patch: `PUT 2.=2:\n+${uniqueNew}` }),
        expected: uniqueInitial.replace(uniqueOld, uniqueNew),
        dir,
      }),
      await runEditPair({
        id: 'repeated_statements',
        label: 'Repeated statements (target #7 of 12)',
        displayPath: 'src/steps.ts',
        initial: repeated.initial,
        exactArgs: { old: repeated.oldText, new: repeated.newText },
        exactEnvelope: formatDwCall({ id: 2, tool: 'dreamwalk.edit', path: 'src/steps.ts' }, [
          ['old', repeated.oldText],
          ['new', repeated.newText],
        ]),
        buildHashline: () => ({
          patch: `PUT ${repeated.targetLine}.=${repeated.targetLine}:\n+  recordMetric('step', 'updated');`,
        }),
        expected: repeated.expected,
        dir,
      }),
      await runEditPair({
        id: 'delete_100_lines',
        label: 'Delete 100-line deprecated block',
        displayPath: 'src/legacy.ts',
        initial: del100.initial,
        exactArgs: { old: del100.oldText, new: '' },
        exactEnvelope: formatDwCall({ id: 2, tool: 'dreamwalk.edit', path: 'src/legacy.ts' }, [
          ['old', del100.oldText],
          ['new', ''],
        ]),
        buildHashline: () => ({ patch: `CUT ${del100.startLine}.=${del100.endLine}` }),
        expected: del100.expected,
        dir,
      }),
      await runEditPair({
        id: 'five_distant_regions',
        label: 'Five distant edits in one file',
        displayPath: 'src/workflow.ts',
        initial: five.initial,
        exactArgs: { edits: five.edits },
        exactEnvelope: formatDwCall({ id: 2, tool: 'dreamwalk.edit', path: 'src/workflow.ts', edits: five.edits }),
        buildHashline: () => ({ patch: five.patch }),
        expected: five.expected,
        dir,
      }),
      await runEditPair({
        id: 'deeply_nested',
        label: 'Deeply nested branch edit',
        displayPath: 'src/router.ts',
        initial: nested.initial,
        exactArgs: { old: nested.oldText, new: nested.newText },
        exactEnvelope: formatDwCall({ id: 2, tool: 'dreamwalk.edit', path: 'src/router.ts' }, [
          ['old', nested.oldText],
          ['new', nested.newText],
        ]),
        buildHashline: () => ({
          patch: `PUT ${nested.targetLine}.=${nested.targetLine}:\n+            const payload = formatRecord(item, { mode: 'priority' });`,
        }),
        expected: nested.expected,
        dir,
      }),
      await runConcurrentModificationTask(dir),
      await runCreateNewFileTask(dir),
      await runAppendPlainTextTask(dir),
    ];

    const totalExactChars = tasks.reduce((sum, task) => sum + (task.exact?.chars ?? 0), 0);
    const totalHashlineChars = tasks.reduce((sum, task) => sum + (task.hashline?.chars ?? 0), 0);
    const charSavingsPct = totalExactChars > 0 ? ((totalExactChars - totalHashlineChars) / totalExactChars) * 100 : 0;

    const report = {
      tasks,
      summary: {
        totalExactChars,
        totalHashlineChars,
        charSavingsPct,
      },
      markdown: '',
    };
    report.markdown = formatBenchmarkMarkdown(report);
    return report;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = await runHashlineBenchmark();
  process.stdout.write(report.markdown + '\n');
}
