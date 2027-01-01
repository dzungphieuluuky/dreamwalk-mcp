import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseLiteralDirect } from '../../pages/content/src/render_prescript/src/parser/literalCommand';

const ROOT = resolve(__dirname, '../..');
const ALLOWED_PNPM_SUBCOMMANDS = new Set([
  'install',
  'exec',
  'dlx',
  '--filter',
  '-F',
  'run',
  'add',
  'remove',
  'update',
  'why',
  'list',
  'ls',
]);

function trackedFiles(): Set<string> {
  const out = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' });
  return new Set(out.split('\0').filter(Boolean));
}

function activeDocFiles(tracked: Set<string>): string[] {
  const candidates = ['AGENTS.md', 'README.md', 'apps/native-host/README.md'];
  const skillsDir = join(ROOT, '.agents/skills');
  if (existsSync(skillsDir)) {
    for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        const rel = `.agents/skills/${entry.name}/SKILL.md`;
        candidates.push(rel);
      }
    }
  }
  return candidates.filter(rel => tracked.has(rel) && existsSync(join(ROOT, rel)));
}

describe('doc, rule, and command integrity', () => {
  const tracked = trackedFiles();
  const docs = activeDocFiles(tracked);
  const pkgScripts = new Set(Object.keys(JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).scripts ?? {}));

  it('keeps setup instructions on the supported proxy endpoint', () => {
    for (const file of ['README.md', 'site/index.html', 'site/privacy.html']) {
      const text = readFileSync(join(ROOT, file), 'utf8');
      expect(text).toContain('http://localhost:3006/mcp');
      expect(text).not.toMatch(/localhost:3006\/(sse|message)|--outputTransport (ws|sse)\b/);
    }
  });

  it('resolves every @include directive in tracked agent docs to a git-tracked file', () => {
    const errors: string[] = [];
    for (const rel of docs) {
      const text = readFileSync(join(ROOT, rel), 'utf8');
      for (const m of text.matchAll(/^@([^\s]+)$/gm)) {
        const target = m[1];
        if (!tracked.has(target)) {
          errors.push(`${rel}: @${target} does not resolve to a git-tracked file`);
        }
      }
    }
    expect(errors, errors.join('\n')).toEqual([]);
  });

  it('resolves every local markdown link to an existing file or directory', () => {
    const errors: string[] = [];
    for (const rel of docs) {
      const text = readFileSync(join(ROOT, rel), 'utf8');
      const dir = dirname(join(ROOT, rel));
      for (const m of text.matchAll(/\[[^\]]+\]\(([^)#\s]+)(?:#[^)]*)?\)/g)) {
        const target = m[1];
        if (/^(https?:|mailto:|data:)/.test(target)) continue;
        if (!existsSync(resolve(dir, target))) {
          errors.push(`${rel}: broken local link (${target})`);
        }
      }
    }
    expect(errors, errors.join('\n')).toEqual([]);
  });

  it('forbids dangling .md filename references in agent docs and tokens.css header', () => {
    const checkTargets = [
      ...docs.filter(rel => rel === 'AGENTS.md' || rel.startsWith('.agents/skills/')),
      'packages/shared/lib/tokens.css',
    ];
    const errors: string[] = [];
    for (const rel of checkTargets) {
      const text =
        rel === 'packages/shared/lib/tokens.css'
          ? readFileSync(join(ROOT, rel), 'utf8').split('\n').slice(0, 20).join('\n')
          : readFileSync(join(ROOT, rel), 'utf8');
      for (const m of text.matchAll(/\b([A-Za-z0-9_./-]+\.md)\b/g)) {
        const ref = m[1];
        if (!tracked.has(ref) && !tracked.has(ref.replace(/^\.\//, ''))) {
          errors.push(`${rel}: references missing/untracked markdown file ${ref}`);
        }
      }
    }
    expect(errors, errors.join('\n')).toEqual([]);
  });

  it('verifies every backticked root pnpm script command exists in package.json', () => {
    const errors: string[] = [];
    for (const rel of docs) {
      const text = readFileSync(join(ROOT, rel), 'utf8');
      for (const m of text.matchAll(/`pnpm\s+([A-Za-z0-9:_-]+)/g)) {
        const cmd = m[1];
        if (ALLOWED_PNPM_SUBCOMMANDS.has(cmd)) continue;
        if (!pkgScripts.has(cmd)) {
          errors.push(`${rel}: references unknown pnpm script "${cmd}"`);
        }
      }
    }
    // Also scan fenced sh/bash blocks in README.md and AGENTS.md
    for (const rel of docs) {
      const text = readFileSync(join(ROOT, rel), 'utf8');
      for (const block of text.matchAll(/```(?:sh|bash)\n([\s\S]*?)```/g)) {
        for (const line of block[1].split('\n')) {
          const m = /^\s*pnpm\s+([A-Za-z0-9:_-]+)/.exec(line);
          if (!m) continue;
          const cmd = m[1];
          if (ALLOWED_PNPM_SUBCOMMANDS.has(cmd)) continue;
          if (!pkgScripts.has(cmd)) {
            errors.push(`${rel}: shell block references unknown pnpm script "${cmd}"`);
          }
        }
      }
    }
    expect(errors, errors.join('\n')).toEqual([]);
  });

  it('keeps README.md Tool call format aligned with the live @@DW_CALL parser and free of retired syntax', () => {
    const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
    const match = /## Tool call format\n([\s\S]*?)(?:\n## |$)/.exec(readme);
    expect(match, 'README.md must contain ## Tool call format').not.toBeNull();
    const section = match![1];
    expect(section).not.toMatch(/"function_call_start"|<mcp_call>|<invoke>/);
    const fence = /~~~text\n([\s\S]*?)\n~~~/.exec(section);
    expect(fence, 'README.md Tool call format must show a ~~~text @@DW_CALL example').not.toBeNull();
    const parsed = parseLiteralDirect(fence![1]);
    expect(parsed.error).toBeNull();
    expect(parsed.complete).toBe(true);
    expect(parsed.tool).toBeTruthy();
  });

  it('documents every permission declared in manifest.ts in the README permission table', () => {
    const manifest = readFileSync(join(ROOT, 'chrome-extension/manifest.ts'), 'utf8');
    const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
    const permissions = new Set<string>();
    for (const key of ['permissions', 'optional_permissions', 'optional_host_permissions']) {
      const match = new RegExp(`(^|\\n)\\s*${key}: \\[([^\\]]+)\\]`).exec(manifest);
      expect(match, `manifest.ts must declare ${key}`).not.toBeNull();
      for (const m of match![2].matchAll(/'([^']+)'/g)) permissions.add(m[1]);
    }
    expect(permissions.size).toBeGreaterThan(0);
    const missing = [...permissions].filter(p => !readme.includes(`\`${p}\``));
    expect(missing, `README permission table missing: ${missing.join(', ')}`).toEqual([]);
  });

  it('forbids manual rtk prefixing instructions in tracked docs', () => {
    const errors: string[] = [];
    for (const rel of docs) {
      const text = readFileSync(join(ROOT, rel), 'utf8');
      if (/Prefix external programs with\s+`rtk`|\brtk git status\b/.test(text)) {
        errors.push(`${rel}: contradicts transparent RTK hooks by instructing manual rtk prefixing`);
      }
    }
    expect(errors, errors.join('\n')).toEqual([]);
  });
});
