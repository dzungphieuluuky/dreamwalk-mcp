// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';

import { containsFunctionCalls } from '../../pages/content/src/render_prescript/src/parser/functionParser';

// Regression fixture (ChatGPT): prescript detection recognized only JSON
// function_call lines and antml <invoke>; <mcp_call> was invisible, so no
// card rendered and nothing executed on ChatGPT.
const CHATGPT_CALL = `<mcp_call id="2" tool="desktop-commander.start_process"><args>{"command":"cd '/run/media/dung-pham/DATA/personal/MCP-SuperAssistant' || exit 1
git --no-optional-locks status --short --branch --untracked-files=normal
git log -6 --date=short --format='%h %ad %s'
rg --files --hidden -g '!.git' -g '!node_modules' -g '!dist' -g '!build' -g '!coverage' -g '!vendor' -g '!*.lock' -g '!package-lock.json' -g '!pnpm-lock.yaml' -g '!yarn.lock' | sort | head -n 260
for audit_path in AGENTS.md package.json README.md; do
  if [ -f \\"$audit_path\\" ]; then
    head -v -n 200 \\"$audit_path\\"
  fi
done","timeout_ms":10000}</args></mcp_call>`;

describe('prescript <mcp_call> detection', () => {
  it('recognizes a complete <mcp_call> block as an executable call', () => {
    const block = document.createElement('div');
    block.textContent = CHATGPT_CALL;
    const info = containsFunctionCalls(block);
    expect(info.hasFunctionCalls).toBe(true);
    expect(info.detectedBlockType).toBe('mcp_call');
    expect(info.isComplete).toBe(true);
    expect(info.invokeName).toBe('desktop-commander.start_process');
  });

  it('detects streaming <mcp_call> before completion', () => {
    const block = document.createElement('div');
    block.textContent = CHATGPT_CALL.slice(0, 120);
    const info = containsFunctionCalls(block);
    expect(info.hasFunctionCalls).toBe(true);
    expect(info.detectedBlockType).toBe('mcp_call');
    expect(info.isComplete).toBe(false);
  });

  it('still detects antml invoke blocks', () => {
    const block = document.createElement('div');
    block.textContent =
      '<function_calls><invoke name="x"><parameter name="a">1</parameter></invoke></function_calls>';
    const info = containsFunctionCalls(block);
    expect(info.detectedBlockType).toBe('antml');
    expect(info.isComplete).toBe(true);
  });
});
