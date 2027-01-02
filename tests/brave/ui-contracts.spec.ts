import { expect, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { call, test, turn } from './fixture';

type TokenMap = Record<string, string>;

function loadCanonicalTokens(): { light: TokenMap; dark: TokenMap } {
  const css = readFileSync(resolve('packages/shared/lib/tokens.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const light: TokenMap = {};
  const dark: TokenMap = {};
  const blockRe = /([^{}]+)\{([^{}]+)\}/g;
  let block: RegExpExecArray | null;
  while ((block = blockRe.exec(css)) !== null) {
    const target = /dark/.test(block[1]) ? dark : light;
    for (const m of block[2].matchAll(/(--ma-[a-z0-9-]+)\s*:\s*([^;]+);/g)) {
      target[m[1]] = m[2].replace(/\s+/g, ' ').trim().toLowerCase();
    }
  }
  return { light, dark };
}

function normalizeColor(raw: string): string {
  const v = raw.trim().toLowerCase();
  const shortHex = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/.exec(v);
  if (shortHex) {
    return `#${shortHex[1]}${shortHex[1]}${shortHex[2]}${shortHex[2]}${shortHex[3]}${shortHex[3]}`;
  }
  return v;
}

const TRACKED_TOKENS = ['--ma-bg', '--ma-card', '--ma-foreground', '--ma-ring'] as const;

async function readTokensOn(page: Page, selector: string, shadowInner?: string): Promise<TokenMap> {
  return page.evaluate(
    ({ sel, inner, keys }) => {
      const host = document.querySelector(sel);
      if (!host) throw new Error(`Missing surface ${sel}`);
      const el = inner ? host.shadowRoot?.querySelector(inner) : host;
      if (!el) throw new Error(`Missing shadow surface ${sel} -> ${inner}`);
      const st = getComputedStyle(el);
      const out: Record<string, string> = {};
      for (const k of keys) out[k] = st.getPropertyValue(k).trim();
      return out;
    },
    { sel: selector, inner: shadowInner, keys: [...TRACKED_TOKENS] },
  );
}

async function contrastRatioOn(
  page: Page,
  selector: string,
  bgFallbackSelector?: string,
  shadowHostSelector?: string,
): Promise<number> {
  return page.evaluate(
    ({ sel, bgSel, hostSel }) => {
      const root: ParentNode | null = hostSel ? (document.querySelector(hostSel)?.shadowRoot ?? null) : document;
      if (!root) throw new Error(`Missing shadow root for ${hostSel}`);
      const el = root.querySelector(sel) as HTMLElement | null;
      if (!el) throw new Error(`Missing element ${hostSel ? `${hostSel} >> ` : ''}${sel}`);
      const canvas = document.createElement('canvas');
      canvas.width = 1;
      canvas.height = 1;
      const ctx = canvas.getContext('2d')!;
      const parseRgba = (css: string): [number, number, number, number] => {
        ctx.clearRect(0, 0, 1, 1);
        ctx.fillStyle = css;
        ctx.fillRect(0, 0, 1, 1);
        const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
        return [r, g, b, a / 255];
      };
      const luminance = ([r, g, b]: [number, number, number, number]) => {
        const toLinear = (c: number) => {
          const s = c / 255;
          return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
        };
        return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
      };
      const effectiveBg = (node: Element | null): [number, number, number, number] => {
        let cur: Element | null = node;
        while (cur) {
          const rgba = parseRgba(getComputedStyle(cur).backgroundColor);
          if (rgba[3] > 0.9) return rgba;
          cur = cur.parentElement;
        }
        return bgSel ? parseRgba(getComputedStyle(root.querySelector(bgSel)!).backgroundColor) : [255, 255, 255, 1];
      };
      const fg = parseRgba(getComputedStyle(el).color);
      const bg = effectiveBg(el);
      const l1 = Math.max(luminance(fg), luminance(bg));
      const l2 = Math.min(luminance(fg), luminance(bg));
      return (l1 + 0.05) / (l2 + 0.05);
    },
    { sel: selector, bgSel: bgFallbackSelector, hostSel: shadowHostSelector },
  );
}

test('all 3 rendering contexts follow host luminance (not OS prefers-color-scheme) with canonical --ma-* tokens', async ({
  lab,
}, info) => {
  const { page } = lab;
  const canonical = loadCanonicalTokens();
  await lab.connect('streamable-http');

  const card = await turn(page, call('echo', 1, 'theme contract'));
  await card.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(card.getByRole('status')).toHaveText('dreamwalk.run finished');

  const trigger = page.getByRole('button', { name: /MCP Settings -/ });
  await trigger.click();
  const popover = page.locator('#mcp-popover-portal .mcp-popover');
  await expect(popover).toBeVisible();
  await expect(page.getByTitle('Server settings', { exact: true })).toBeVisible();

  const assertSurfaceTokens = async (mode: 'light' | 'dark') => {
    const expected = canonical[mode];
    for (const [sel, inner] of [
      ['#mcp-popover-portal .mcp-popover', undefined],
      ['.dw-card-host', '.function-block'],
      ['#mcp-sidebar-shadow-host', '.sidebar'],
    ] as const) {
      const actual = await readTokensOn(page, sel, inner);
      for (const k of TRACKED_TOKENS) {
        expect(normalizeColor(actual[k]), `${mode} ${sel}${inner ? ` ${inner}` : ''} ${k}`).toBe(
          normalizeColor(expected[k]),
        );
      }
    }
  };

  // Conflict 1: OS dark, host LIGHT -> all 3 surfaces must stay LIGHT
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.evaluate(() => {
    document.documentElement.classList.remove('dark');
    document.body.classList.remove('dark');
    document.body.style.backgroundColor = '#ffffff';
    document.body.style.color = '#171717';
  });
  await expect(page.locator('html')).toHaveAttribute('data-ma-theme', 'light');
  await expect(popover).toHaveAttribute('data-ma-theme', 'light');
  await expect(card).not.toHaveClass(/theme-dark/);
  await expect(page.locator('#mcp-sidebar-shadow-host')).toHaveClass(/light/);
  await assertSurfaceTokens('light');
  await page.screenshot({ path: info.outputPath('ui-contracts-light.png'), animations: 'disabled' });

  // Conflict 2: OS light, host DARK -> all 3 surfaces must switch to DARK
  await page.emulateMedia({ colorScheme: 'light' });
  await page.evaluate(() => {
    document.documentElement.classList.add('dark');
    document.body.style.backgroundColor = '#181818';
    document.body.style.color = '#ededed';
  });
  await expect(page.locator('html')).toHaveAttribute('data-ma-theme', 'dark');
  await expect(popover).toHaveAttribute('data-ma-theme', 'dark');
  await expect(card).toHaveClass(/theme-dark/);
  await expect(page.locator('#mcp-sidebar-shadow-host')).toHaveClass(/dark/);
  await assertSurfaceTokens('dark');
  await page.screenshot({ path: info.outputPath('ui-contracts-dark.png'), animations: 'disabled' });
});

test('WCAG 2.2 AA names, contrast, target sizes, keyboard focus/restore, and narrow/200%-zoom geometry', async ({
  lab,
}, info) => {
  const { page, worker } = lab;
  await lab.connect('streamable-http');

  const card = await turn(page, call('echo', 1, 'a11y contract'));
  await card.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(card.getByRole('status')).toHaveText('dreamwalk.run finished');

  const trigger = page.getByRole('button', { name: /MCP Settings -/ });
  await trigger.focus();
  await trigger.press('Enter');
  const popover = page.locator('#mcp-popover-portal .mcp-popover');
  await expect(popover).toHaveAttribute('role', 'dialog');
  await expect(popover).toBeVisible();

  // Accessible names on every visible interactive control in popover & execution card (piercing Shadow DOM)
  const missingNames = await page.evaluate(() => {
    const roots: Array<Element | null | undefined> = [
      document.querySelector('#mcp-popover-portal .mcp-popover'),
      document.querySelector('.dw-card-host')?.shadowRoot?.querySelector('.function-block'),
    ];
    const problems: string[] = [];
    for (const root of roots) {
      if (!root) continue;
      const controls = root.querySelectorAll('button, input, [role="button"], [role="checkbox"], [role="switch"]');
      for (const el of controls) {
        const htmlEl = el as HTMLElement;
        const rect = htmlEl.getBoundingClientRect();
        const isToggleInput =
          htmlEl.tagName === 'INPUT' && (htmlEl as HTMLInputElement).type === 'checkbox' && rect.width === 0;
        if (!isToggleInput && (rect.width === 0 || rect.height === 0)) continue;
        const labelledBy = htmlEl.getAttribute('aria-labelledby');
        const labelText = labelledBy
          ? labelledBy
              .split(/\s+/)
              .map(id => root.ownerDocument?.getElementById(id)?.textContent?.trim() ?? '')
              .join(' ')
              .trim()
          : '';
        const associatedLabel = htmlEl.id
          ? (root.querySelector(`label[for="${CSS.escape(htmlEl.id)}"]`)?.textContent?.trim() ?? '')
          : '';
        const wrappingLabel = htmlEl.closest('label')?.textContent?.trim() ?? '';
        const name =
          htmlEl.getAttribute('aria-label')?.trim() ||
          labelText ||
          associatedLabel ||
          wrappingLabel ||
          htmlEl.getAttribute('title')?.trim() ||
          htmlEl.innerText?.trim() ||
          '';
        if (!name) {
          problems.push(`${htmlEl.tagName}.${htmlEl.className}#${htmlEl.id}`);
        }
      }
    }
    return problems;
  });
  expect(missingNames, `Controls missing accessible names: ${missingNames.join(', ')}`).toEqual([]);

  // Primary visible buttons meet WCAG 2.2 AA 24x24 CSS px target size
  const smallButtons = await page.evaluate(() => {
    const targets: Array<{ root: ParentNode | null | undefined; selector: string }> = [
      { root: document, selector: '#mcp-popover-portal .mcp-popover button' },
      { root: document.querySelector('.dw-card-host')?.shadowRoot, selector: '.function-block .execute-button' },
      { root: document.querySelector('.dw-card-host')?.shadowRoot, selector: '.function-block .expand-button' },
      { root: document.querySelector('.dw-card-host')?.shadowRoot, selector: '.function-block .insert-result-button' },
      { root: document.querySelector('.dw-card-host')?.shadowRoot, selector: '.function-block .attach-file-button' },
    ];
    const failures: string[] = [];
    for (const { root, selector } of targets) {
      if (!root) continue;
      for (const el of root.querySelectorAll(selector)) {
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        if (rect.width < 24 || rect.height < 24) {
          const label = (el.getAttribute('aria-label') || el.textContent || selector).trim();
          failures.push(`${label}: ${rect.width.toFixed(1)}x${rect.height.toFixed(1)}`);
        }
      }
    }
    return failures;
  });
  expect(smallButtons, `Buttons smaller than 24x24: ${smallButtons.join(', ')}`).toEqual([]);

  // Contrast ratios in both light & dark themes (>= 4.5:1 for normal text)
  const checkContrasts = async (mode: 'light' | 'dark') => {
    for (const [sel, fallback, shadowHost] of [
      ['.function-block .function-name-text', '.function-block', '.dw-card-host'],
      ['.function-block .result-label', '.function-block', '.dw-card-host'],
      ['#mcp-popover-portal .mcp-toggle-label', '#mcp-popover-portal .mcp-popover', undefined],
      ['#mcp-popover-portal .dw-popover-status-indicator', '#mcp-popover-portal .mcp-popover', undefined],
    ] as const) {
      const ratio = await contrastRatioOn(page, sel, fallback, shadowHost);
      expect(ratio, `${mode} contrast for ${sel}`).toBeGreaterThanOrEqual(4.5);
    }
  };
  await page.evaluate(() => {
    document.documentElement.classList.remove('dark');
    document.body.style.backgroundColor = '#ffffff';
  });
  await expect(page.locator('html')).toHaveAttribute('data-ma-theme', 'light');
  await checkContrasts('light');

  await page.evaluate(() => {
    document.documentElement.classList.add('dark');
    document.body.style.backgroundColor = '#181818';
  });
  await expect(page.locator('html')).toHaveAttribute('data-ma-theme', 'dark');
  // Let .mcp-toggle-item's 150ms background-color transition settle before sampling contrast.
  await page.waitForTimeout(300);
  await checkContrasts('dark');

  // Restore light for keyboard & geometry checks
  await page.evaluate(() => {
    document.documentElement.classList.remove('dark');
    document.body.style.backgroundColor = '#ffffff';
  });
  await expect(page.locator('html')).toHaveAttribute('data-ma-theme', 'light');

  // Keyboard Tab + visible focus + Shift+Tab
  await page.keyboard.press('Tab');
  const firstFocusStyle = await page.evaluate(() => {
    const active = document.activeElement as HTMLElement | null;
    if (!active) return null;
    const isHiddenCheckbox = active.tagName === 'INPUT' && (active as HTMLInputElement).type === 'checkbox';
    const target = isHiddenCheckbox && active.nextElementSibling ? (active.nextElementSibling as HTMLElement) : active;
    const st = getComputedStyle(target);
    return { tag: active.tagName, outlineStyle: st.outlineStyle, boxShadow: st.boxShadow };
  });
  expect(firstFocusStyle).not.toBeNull();
  expect(firstFocusStyle!.outlineStyle !== 'none' || firstFocusStyle!.boxShadow !== 'none').toBe(true);
  await page.keyboard.press('Shift+Tab');

  // Narrow viewport geometry check (375x720)
  const checkGeometry = async (label: string) => {
    const res = await page.evaluate(() => {
      const pop = document.querySelector('#mcp-popover-portal .mcp-popover') as HTMLElement | null;
      if (!pop) return { ok: false, reason: 'popover missing' };
      const popRect = pop.getBoundingClientRect();
      const insideViewport =
        popRect.left >= -1 &&
        popRect.right <= window.innerWidth + 1 &&
        popRect.top >= -1 &&
        popRect.bottom <= window.innerHeight + 1;
      const overlaps: string[] = [];
      const clipped: string[] = [];
      for (const [root, groupSel] of [
        [document, '.dw-popover-status-actions'],
        [document.querySelector('.dw-card-host')?.shadowRoot ?? null, '.function-block .insert-button-container'],
      ] as const) {
        if (!root) continue;
        const group = root.querySelector(groupSel);
        if (!group) continue;
        const btns = Array.from(group.querySelectorAll('button')).filter(b => {
          const r = b.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });
        for (let i = 0; i < btns.length; i++) {
          const bi = btns[i];
          if (bi.scrollWidth > bi.clientWidth + 1) {
            clipped.push(`${groupSel}:${bi.textContent?.trim()}`);
          }
          const ri = bi.getBoundingClientRect();
          for (let j = i + 1; j < btns.length; j++) {
            const rj = btns[j].getBoundingClientRect();
            const hit =
              ri.left < rj.right - 0.5 &&
              ri.right > rj.left + 0.5 &&
              ri.top < rj.bottom - 0.5 &&
              ri.bottom > rj.top + 0.5;
            if (hit) overlaps.push(`${groupSel}:${bi.textContent?.trim()}<->${btns[j].textContent?.trim()}`);
          }
        }
      }
      return {
        ok: insideViewport && overlaps.length === 0 && clipped.length === 0,
        insideViewport,
        popRect: { left: popRect.left, right: popRect.right, top: popRect.top, bottom: popRect.bottom },
        viewport: [window.innerWidth, window.innerHeight],
        overlaps,
        clipped,
      };
    });
    expect(res, `${label}: ${JSON.stringify(res)}`).toMatchObject({ ok: true });
  };

  await page.setViewportSize({ width: 375, height: 720 });
  await page.waitForTimeout(200);
  await page.screenshot({ path: info.outputPath('ui-contracts-narrow-375.png'), animations: 'disabled' });
  await checkGeometry('narrow-375');

  // 200% zoom geometry check (1280x720 at zoom 2)
  await page.setViewportSize({ width: 1280, height: 720 });
  const tabId = await worker.evaluate(async () => (await chrome.tabs.query({ url: 'https://chatgpt.com/*' }))[0].id!);
  await worker.evaluate(({ id }) => chrome.tabs.setZoom(id, 2), { id: tabId });
  await expect.poll(() => page.evaluate(() => innerWidth)).toBeCloseTo(640, -1);
  await page.waitForTimeout(200);
  await page.screenshot({ path: info.outputPath('ui-contracts-zoom-200.png'), animations: 'disabled' });
  await checkGeometry('zoom-200');
  await worker.evaluate(id => chrome.tabs.setZoom(id, 1), tabId);

  // Escape closes popover and restores focus to trigger button
  await page.keyboard.press('Escape');
  await expect(popover).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
});
