#!/usr/bin/env node
/**
 * Extract changelog highlights and build GitHub Release notes.
 * Pure Node 22+ ESM with zero external dependencies.
 *
 * Usage:
 *   node scripts/release-notes.mjs <tag> [--quick-start-only] [--changelog <path>]
 */
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_CHANGELOG = join(dirname(fileURLToPath(import.meta.url)), '..', 'CHANGELOG.md');

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeTag(tag) {
  const trimmed = String(tag).trim();
  return trimmed.startsWith('v') ? trimmed : `v${trimmed}`;
}

export function extractChangelogSection(changelogText, tag) {
  const version = normalizeTag(tag).slice(1);
  if (!version) return null;

  const lines = changelogText.replace(/\r\n/g, '\n').split('\n');
  const headingRe = new RegExp(`^##\\s+v?${escapeRegExp(version)}(?:\\s|\\(|$)`);
  const startIndex = lines.findIndex(line => headingRe.test(line));
  if (startIndex === -1) return null;

  const bodyLines = [];
  for (let i = startIndex + 1; i < lines.length; i += 1) {
    if (/^##\s+/.test(lines[i])) break;
    bodyLines.push(lines[i]);
  }

  const section = bodyLines.join('\n').trim();
  return section.length > 0 ? section : null;
}

export function formatQuickStart(tag) {
  const normalizedTag = normalizeTag(tag);
  return [
    '## Quick start',
    '',
    `1. Download **\`dreamwalk-mcp-${normalizedTag}-chrome.zip\`** (Chrome/Brave/Edge) or **\`dreamwalk-mcp-${normalizedTag}-firefox.xpi\`** (Firefox) below.`,
    '2. For Chrome/Brave/Edge: extract the zip, open `brave://extensions` or `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select the extracted folder.',
    '3. Run `npx -y dzungphieuluuky/dreamwalk-mcp` in a terminal (Node.js 22.12+).',
  ].join('\n');
}

export function formatReleaseNotes(tag, changelogText) {
  const section = extractChangelogSection(changelogText, tag);
  if (!section) return null;
  return `## Highlights\n\n${section}\n\n${formatQuickStart(tag)}\n`;
}

function parseArgs(argv) {
  let tag = null;
  let quickStartOnly = false;
  let changelogPath = DEFAULT_CHANGELOG;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--quick-start-only') {
      quickStartOnly = true;
    } else if (arg === '--changelog') {
      const next = argv[i + 1];
      if (!next) return { error: 'Missing path for --changelog' };
      changelogPath = resolve(next);
      i += 1;
    } else if (!arg.startsWith('-') && !tag) {
      tag = arg;
    } else {
      return { error: `Unexpected argument: ${arg}` };
    }
  }

  if (!tag) return { error: 'Usage: node scripts/release-notes.mjs <tag> [--quick-start-only] [--changelog <path>]' };
  return { tag, quickStartOnly, changelogPath };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.error) {
    process.stderr.write(`${parsed.error}\n`);
    process.exit(1);
  }

  if (parsed.quickStartOnly) {
    process.stdout.write(`${formatQuickStart(parsed.tag)}\n`);
    process.exit(0);
  }

  const changelogText = readFileSync(parsed.changelogPath, 'utf8');
  const notes = formatReleaseNotes(parsed.tag, changelogText);
  if (!notes) {
    process.stderr.write(`No changelog entry found for ${parsed.tag}\n`);
    process.exit(1);
  }

  process.stdout.write(notes);
}
