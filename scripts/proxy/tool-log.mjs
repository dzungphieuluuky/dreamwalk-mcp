import { appendFileSync, mkdirSync, statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import { stripVTControlCharacters } from 'node:util';

export const DEFAULT_LOG_CALLS_DIR = './log_calls';
export const DEFAULT_MAX_OUTPUT_CHARS = 8192;

const SHELL_TOOL_RE = /(?:^|\.)(?:sh|bash|shell|execute_command|start_process)$/i;
const FILE_TOOL_RE = /(?:^|\.)(?:read|edit|write|write_file|edit_file|read_file)$/i;
const SEARCH_TOOL_RE = /(?:^|\.)(?:search|grep|rg|find|start_search)$/i;
const EXIT_CODE_RE = /^\[exit\s+(-?\d+)\b/;

const SECRET_PATTERNS = [
  [/(\b(?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]'],
  [
    /(\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{16,}|xox[abprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{16,}))/g,
    '[REDACTED]',
  ],
  [/(:\/\/[^/\s:@]+:)[^/\s@]+(@)/gi, '$1[REDACTED]$2'],
  [/(--token(?:=|\s+))(?:"[^"]*"|'[^']*'|[^\s'"]+)/gi, '$1[REDACTED]'],
  [
    /(\b(?:API_KEY|ACCESS_TOKEN|AUTH_TOKEN|SECRET|PASSWORD|TOKEN)\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s'"]+)/gi,
    '$1[REDACTED]',
  ],
];

const clean = value =>
  stripVTControlCharacters(String(value))
    .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, ' ')
    .trim();

function cap(text, max) {
  return text.length <= max ? text : text.slice(0, Math.max(0, max - 1)) + '…';
}

export function redactString(text) {
  let out = String(text);
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

const sensitiveKey = /(?:token|secret|password|api_?key|authorization|job_?id)/i;

export function redactValue(value, depth = 0) {
  if (depth > 6) return '[REDACTED]';
  if (value == null) return value;
  if (typeof value === 'string') return redactString(value);
  if (Array.isArray(value)) return value.map(item => redactValue(item, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (sensitiveKey.test(key)) {
        out[key] = '[REDACTED]';
      } else {
        out[key] = redactValue(item, depth + 1);
      }
    }
    return out;
  }
  return value;
}

// Extract a short head label for terminal display (e.g., "rm", "ls", "python3", "git status").
function isBackgroundCall(name, args) {
  return name === 'dreamwalk.job' || (name === 'dreamwalk.sh' && args?.background === true);
}

export function summarizeToolCall(name, args) {
  if (!args || typeof args !== 'object' || isBackgroundCall(name, args)) return '';
  if (SHELL_TOOL_RE.test(name) && typeof args.command === 'string') {
    const cmd = clean(redactString(args.command));
    if (!cmd) return '';
    // Skip leading env assignments like FOO=1 bar so the preview shows the actual binary.
    const tokens = cmd.split(/\s+/).filter(Boolean);
    let idx = 0;
    while (idx < tokens.length - 1 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) idx++;
    const head = tokens[idx] === 'rtk' && tokens[idx + 1] ? `${tokens[idx]} ${tokens[idx + 1]}` : (tokens[idx] ?? '');
    return cap(head, 40);
  }
  if (FILE_TOOL_RE.test(name)) {
    const raw = args.path ?? args.file_path ?? args.target;
    if (typeof raw === 'string' && raw.trim()) return cap(clean(redactString(basename(raw.trim()))), 40);
  }
  if (SEARCH_TOOL_RE.test(name) && typeof args.query === 'string' && args.query.trim()) {
    return cap(`"${clean(redactString(args.query))}"`, 40);
  }
  for (const [key, val] of Object.entries(args)) {
    if (sensitiveKey.test(key)) continue;
    if (typeof val === 'string' && val.trim()) return cap(clean(redactString(val)), 40);
    if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  }
  return '';
}

export function extractSite(meta) {
  const site = meta && typeof meta === 'object' ? meta['dreamwalk/site'] : undefined;
  return typeof site === 'string' && site.trim() ? cap(clean(site), 80) : undefined;
}

export function extractAdapter(meta) {
  const adapter = meta && typeof meta === 'object' ? meta['dreamwalk/adapter'] : undefined;
  return typeof adapter === 'string' && adapter.trim() ? cap(clean(adapter), 40) : undefined;
}

export function parseObservation(response, maxOutputChars = DEFAULT_MAX_OUTPUT_CHARS) {
  const rpcError = response?.error;
  const result = response?.result;
  const isError = Boolean(!response || rpcError || result?.isError);
  const rawText = rpcError
    ? String(rpcError.message ?? '')
    : Array.isArray(result?.content)
      ? result.content
          .map(item => (item && typeof item.text === 'string' ? item.text : ''))
          .filter(Boolean)
          .join('\n')
      : '';
  const exitMatch = EXIT_CODE_RE.exec(rawText.trimStart());
  const exitCode = exitMatch ? Number(exitMatch[1]) : null;
  const redacted = redactString(rawText);
  const truncated = redacted.length > maxOutputChars;
  return {
    ok: !isError,
    is_error: isError,
    exit_code: exitCode,
    error_code: rpcError ? String(rpcError.code ?? 'RPC_ERROR') : result?.isError ? 'TOOL_ERROR' : null,
    output: truncated ? redacted.slice(0, maxOutputChars) : redacted,
    output_chars: redacted.length,
    truncated,
  };
}

function resolveLogFile(targetPath, episodeId) {
  const abs = resolve(targetPath || DEFAULT_LOG_CALLS_DIR);
  let isDir = false;
  try {
    isDir = statSync(abs).isDirectory();
  } catch {
    isDir = !abs.toLowerCase().endsWith('.jsonl');
  }
  if (!isDir) return abs;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return join(abs, `session-${stamp}-${episodeId.slice(-6)}.jsonl`);
}

export function createCallLogger(
  targetPath = DEFAULT_LOG_CALLS_DIR,
  { maxOutputChars = DEFAULT_MAX_OUTPUT_CHARS, onWarn, os = process.platform, cwd = process.cwd() } = {},
) {
  const episodeId = `ep_${new Date().toISOString().slice(0, 10).replace(/-/g, '')}_${randomUUID().slice(0, 8)}`;
  const filePath = resolveLogFile(targetPath, episodeId);
  const safeMax = Number.isInteger(maxOutputChars) && maxOutputChars >= 0 ? maxOutputChars : DEFAULT_MAX_OUTPUT_CHARS;
  let stepId = 0;
  let dirReady = false;
  let warned = false;

  function write({ name, args, meta, response, durationMs = 0, preview }) {
    stepId += 1;
    const background = isBackgroundCall(name, args);
    const record = {
      schema: 1,
      episode_id: episodeId,
      step_id: stepId,
      turn_id: typeof meta?.['dreamwalk/turn'] === 'string' ? clean(meta['dreamwalk/turn']) : null,
      ts: new Date().toISOString(),
      env: {
        site: extractSite(meta) ?? null,
        adapter: extractAdapter(meta) ?? null,
        os,
        cwd: clean(redactString(typeof args?.cwd === 'string' && args.cwd.trim() ? args.cwd : cwd)),
      },
      tool: name,
      preview: background ? '' : preview !== undefined ? clean(redactString(preview)) : summarizeToolCall(name, args),
      action: {
        name,
        arguments: background ? {} : redactValue(args ?? {}),
      },
      observation: parseObservation(response, background ? 0 : safeMax),
      duration_ms: Math.round(durationMs),
      reward: null,
      eval: null,
    };
    try {
      if (!dirReady) {
        mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
        dirReady = true;
      }
      appendFileSync(filePath, JSON.stringify(record) + '\n', { mode: 0o600 });
    } catch (err) {
      if (!warned) {
        warned = true;
        onWarn?.(`Call log disabled (${filePath}): ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  return { episodeId, filePath, write };
}
