/**
 * Post-process a raw tool result into LLM-friendly markdown for auto-attach.
 *
 * Pure and deterministic: unwraps the `<function_result>` shell envelope,
 * lifts process metadata and test outcomes into a scannable header, splits
 * `=== HEADING ===` sections, and fences raw output so tool syntax (cargo
 * logs, markers, make-style output) is never reinterpreted as markdown.
 */

const ANSI_RE = /\u001b\[[0-9;]*[A-Za-z]/g;

function cleanLines(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(ANSI_RE, '')
    .split('\n')
    .map(line => line.replace(/[ \t]+$/, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function fenceFor(body: string): string {
  let longest = 0;
  for (const run of body.matchAll(/`+/g)) longest = Math.max(longest, run[0].length);
  return '`'.repeat(Math.max(3, longest + 1));
}

// Trim blank edges only — preserve first-line indentation of raw output.
function trimBlankLines(text: string): string {
  return text.replace(/^\n+/, '').replace(/\n+$/, '');
}

function titleCaseHeading(raw: string): string {
  const lower = raw.trim().toLowerCase();
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

function testSummary(main: string): string | null {
  const result = /^test result:\s*(.+)$/m.exec(main)?.[1]?.trim();
  if (!result) return null;
  const count = (label: string) => {
    const nums = result.split(label)[0]?.match(/\d+/g);
    return nums?.[nums.length - 1];
  };
  const passed = count('passed');
  const failed = count('failed');
  const ignored = count('ignored');
  const duration = /\((?:finished in\s*)?([\d.]+s)\)|finished in\s*([\d.]+s)/.exec(result);
  const parts = [
    passed ? `${passed} passed` : null,
    failed ? `${failed} failed` : null,
    ignored ? `${ignored} ignored` : null,
  ].filter(Boolean);
  const summary = parts.length >= 2 ? parts.join(', ') : result;
  const took = duration?.[1] ?? duration?.[2];
  return `Tests: ${summary}${took ? ` (finished in ${took})` : ''}`;
}

export function toResultMarkdown(raw: string): string {
  let text = cleanLines(raw);
  if (text.startsWith('---\n')) text = text.slice(4).trimStart();

  let callId: string | undefined;
  const wrapped = /<function_result[^>]*\bcall_id="([^"]+)"[^>]*>([\s\S]*?)<\/function_result>/.exec(text);
  if (wrapped) {
    callId = wrapped[1];
    text = cleanLines(wrapped[2]);
  }

  const meta: Array<[string, string]> = [];
  if (callId) meta.push(['Call ID', callId]);

  const started = /^Process started with PID (\d+) \((.*)\)$/m.exec(text);
  if (started) {
    meta.push(['PID', started[1]], ['Shell', started[2].replace(/^shell:\s*/, '')]);
    text = trimBlankLines(text.replace(started[0], ''));
  }
  if (/has finished execution/.test(text)) {
    meta.push(['Status', 'finished']);
    text = trimBlankLines(
      text
        .split('\n')
        .filter(line => !/has finished execution/.test(line))
        .join('\n'),
    );
  }
  text = trimBlankLines(
    text
      .split('\n')
      .filter(line => line.trim() !== 'Initial output:')
      .join('\n'),
  );

  // Split main output from `=== HEADING ===` sections (shell-tool convention).
  const sections: Array<{ title?: string; body: string }> = [{ body: '' }];
  for (const line of text.split('\n')) {
    const heading = /^=== (.+?) ===$/.exec(line.trim());
    if (heading) sections.push({ title: titleCaseHeading(heading[1]), body: '' });
    else sections[sections.length - 1].body += `${line}\n`;
  }
  for (const section of sections) section.body = section.body.replace(/^\n+/, '').replace(/\n+$/, '');

  const blocks: string[] = ['# Tool result'];
  if (meta.length) {
    blocks.push(['| Field | Value |', '| --- | --- |', ...meta.map(([k, v]) => `| ${k} | ${v} |`)].join('\n'));
  }
  const summary = testSummary(sections[0].body);
  if (summary) blocks.push(`## Summary\n\n- ${summary}`);
  sections.forEach((section, index) => {
    if (!section.body) return;
    const fence = fenceFor(section.body);
    const heading = section.title ?? (sections.length > 1 ? 'Output' : null);
    blocks.push(`${heading ? `## ${heading}\n\n` : ''}${fence}text\n${section.body}\n${fence}`);
  });
  return `${blocks.join('\n\n')}\n`;
}
