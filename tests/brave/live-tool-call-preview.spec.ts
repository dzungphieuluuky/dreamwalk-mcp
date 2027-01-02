import { expect } from '@playwright/test';
import { test, turn } from './fixture';

const TOKEN = 'LVPRV1';

test.describe('live tool call source preview', () => {
  test.use({ automation: { autoExecute: false } });

  test('streams 500 lines with scroll follow/pause, keeps proxy calls at zero until @@DW_END, and preserves open preview past 1500ms', async ({
    lab,
  }, info) => {
    const { page } = lab;
    await lab.connect();

    const header = `// @dw:run ${TOKEN} #1`;
    const firstChunk = [
      header,
      'return await mcp.sample.echo({',
      '  message: "hello-500",',
      '  lines: [',
      '    "line-001",',
      '    "line-002",',
      '    "line-003",',
    ].join('\n');

    const card = await turn(page, firstChunk);
    await expect(card).toBeVisible();

    const params = card.locator('.function-params');
    const rawToggle = card.locator('.raw-toggle');
    const sourcePanel = card.locator('.dw-source-panel');
    const viewport = card.locator('.dw-preview-viewport');
    const pre = card.locator('.xml-results-panel pre');
    const followBtn = card.locator('.dw-preview-follow-btn');

    // Default state while streaming: raw panel stays hidden until user toggles it.
    // Note: parseLiteralDirect returns args: {} until // @dw:end arrives, so .function-params is empty mid-stream.
    await expect(sourcePanel).toBeHidden();
    await expect(viewport).toBeHidden();
    await expect(rawToggle).toBeVisible();
    await expect(rawToggle).toHaveText('View raw');
    await expect(rawToggle).toHaveAttribute('aria-expanded', 'false');
    expect(await card.evaluate(el => el.classList.contains('raw-open'))).toBe(false);
    expect(lab.calls()).toHaveLength(0);
    await page.screenshot({ path: info.outputPath('live-default-streaming.png') });

    // Keyboard activation (Enter opens raw & hides params; Space closes raw & restores params).
    await rawToggle.focus();
    await page.keyboard.press('Enter');
    await expect(viewport).toBeVisible();
    await expect(params).toBeHidden();
    await expect(rawToggle).toHaveText('Hide raw');
    await expect(rawToggle).toHaveAttribute('aria-expanded', 'true');
    expect(await card.evaluate(el => el.classList.contains('raw-open'))).toBe(true);
    expect(await rawToggle.evaluate(el => getComputedStyle(el).marginTop)).toBe('0px');

    await page.keyboard.press('Space');
    await expect(viewport).toBeHidden();
    await expect(rawToggle).toHaveText('View raw');
    await expect(rawToggle).toHaveAttribute('aria-expanded', 'false');
    expect(await card.evaluate(el => el.classList.contains('raw-open'))).toBe(false);

    // Click View raw to inspect single-panel raw view during streaming.
    await rawToggle.click();
    await expect(viewport).toBeVisible();
    await expect(params).toBeHidden();
    await expect(rawToggle).toHaveText('Hide raw');
    await expect(rawToggle).toHaveAttribute('aria-expanded', 'true');
    await expect(viewport).toHaveAttribute('role', 'region');
    await expect(viewport).toHaveAttribute('tabindex', '0');
    await expect(pre).toContainText('line-001');
    expect(lab.calls()).toHaveLength(0);
    await page.screenshot({ path: info.outputPath('live-raw-single-panel.png') });

    // Stream 500 lines in chunks while holding back @@DW_END.
    for (let start = 4; start <= 460; start += 40) {
      const lines: string[] = [];
      for (let i = start; i < start + 40; i++) {
        lines.push(`    "line-${String(i).padStart(3, '0')}  indented_payload_${i}",`);
      }
      await page.locator('main').evaluate((_, chunk) => {
        const src = document.querySelector('main > div:last-of-type > pre');
        if (src) src.textContent = `${src.textContent}\n${chunk}`;
      }, lines.join('\n'));
    }

    await expect(pre).toContainText('line-459');
    expect(lab.calls()).toHaveLength(0);
    await page.screenshot({ path: info.outputPath('live-generating.png') });

    // Panel should have auto-scrolled near bottom while following.
    const nearBottom = await viewport.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight <= 24);
    expect(nearBottom).toBe(true);
    await expect(followBtn).toBeHidden();

    // User scrolls up to read earlier lines -> Follow latest appears.
    const pageScrollBefore = await page.evaluate(() => window.scrollY);
    await viewport.evaluate(el => {
      el.scrollTop = 20;
      el.dispatchEvent(new Event('scroll'));
    });
    await expect(followBtn).toBeVisible();

    // Append more lines while paused -> scroll position remains stable and page does not jump.
    const pausedChunk = Array.from(
      { length: 40 },
      (_, idx) => `    "line-${String(460 + idx).padStart(3, '0')}",`,
    ).join('\n');
    await page.locator('main').evaluate((_, chunk) => {
      const src = document.querySelector('main > div:last-of-type > pre');
      if (src) src.textContent = `${src.textContent}\n${chunk}`;
    }, pausedChunk);
    await expect(pre).toContainText('line-499');
    const scrollAfterAppend = await viewport.evaluate(el => el.scrollTop);
    expect(scrollAfterAppend).toBeLessThanOrEqual(40);
    const pageScrollAfter = await page.evaluate(() => window.scrollY);
    expect(pageScrollAfter).toBe(pageScrollBefore);
    await page.screenshot({ path: info.outputPath('live-paused.png') });

    // Complete while paused and wait > 1600ms -> final line present, panel stays open at paused position.
    await page.locator('main').evaluate((_, endChunk) => {
      const src = document.querySelector('main > div:last-of-type > pre');
      if (src) src.textContent = `${src.textContent}\n${endChunk}`;
    }, `    "line-500"\n  ]\n});\n// @dw:end ${TOKEN} #1`);

    await expect(pre).toContainText('line-500');
    await page.waitForTimeout(1_700);
    await expect(viewport).toBeVisible();
    const scrollAfterComplete = await viewport.evaluate(el => el.scrollTop);
    expect(scrollAfterComplete).toBeLessThanOrEqual(40);
    expect(lab.calls()).toHaveLength(0);

    // Click Follow latest -> resumes scrolling to bottom.
    await followBtn.click();
    await expect(followBtn).toBeHidden();
    const resumedNearBottom = await viewport.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight <= 24);
    expect(resumedNearBottom).toBe(true);

    // Manual Run executes once.
    const runBtn = card.getByRole('button', { name: 'Run', exact: true });
    await expect(runBtn).toBeVisible();
    await runBtn.click();
    await expect(card.getByRole('status')).toHaveText('dreamwalk.run finished');
    expect(lab.calls()).toHaveLength(1);
    await page.screenshot({ path: info.outputPath('live-completed.png') });

    // Click Hide raw -> returns to ONLY .function-params (the above panel) visible.
    await rawToggle.click();
    await expect(viewport).toBeHidden();
    await expect(params).toBeVisible();
    await expect(params).toContainText('line-500');
    await expect(rawToggle).toHaveText('View raw');
    await expect(rawToggle).toHaveAttribute('aria-expanded', 'false');
    expect(await card.evaluate(el => el.classList.contains('raw-open'))).toBe(false);
    await page.screenshot({ path: info.outputPath('live-completed-default-single-panel.png') });

    // Click View raw again on completed card -> hides .function-params, shows ONLY raw panel.
    await rawToggle.click();
    await expect(params).toBeHidden();
    await expect(viewport).toBeVisible();
    await expect(rawToggle).toHaveText('Hide raw');
    await expect(rawToggle).toHaveAttribute('aria-expanded', 'true');
    expect(await card.evaluate(el => el.classList.contains('raw-open'))).toBe(true);
    expect(await rawToggle.evaluate(el => getComputedStyle(el).marginTop)).toBe('0px');
    await page.screenshot({ path: info.outputPath('live-completed-raw-single-panel.png') });
  });

  test('measures foreground DOM-to-paint latency <= 100ms p95 across 40 updates and keeps two cards independent', async ({
    lab,
  }) => {
    const { page } = lab;
    await lab.connect();

    await turn(page, [`// @dw:run ${TOKEN} #10`, 'return await mcp.sample.echo({ message: "card1-init'].join('\n'));
    const card1 = page.locator('main > div').nth(0).locator('.function-block:visible');
    await expect(card1.locator('.dw-preview-viewport')).toBeHidden();
    await card1.locator('.raw-toggle').click();
    await expect(card1.locator('.dw-preview-viewport')).toBeVisible();

    const samples: number[] = [];
    for (let i = 1; i <= 40; i++) {
      const marker = `tick-${String(i).padStart(2, '0')}`;
      const elapsed = await page.evaluate(async m => {
        const src = document.querySelector('main > div:last-of-type > pre');
        const host = document.querySelector('.dw-card-host');
        const pre = host?.shadowRoot?.querySelector('.xml-results-panel pre');
        const t0 = performance.now();
        if (src) src.textContent = `${src.textContent}\n${m}`;
        await new Promise<void>(resolve => {
          const check = () => {
            if (pre?.textContent?.includes(m)) {
              requestAnimationFrame(() => resolve());
            } else {
              requestAnimationFrame(check);
            }
          };
          requestAnimationFrame(check);
        });
        return performance.now() - t0;
      }, marker);
      samples.push(elapsed);
    }

    samples.sort((a, b) => a - b);
    const p95 = samples[Math.min(samples.length - 1, Math.floor(samples.length * 0.95))];
    console.log(
      `[live-preview-perf] samples=${samples.length} p50=${samples[20].toFixed(1)}ms p95=${p95.toFixed(1)}ms max=${samples[samples.length - 1].toFixed(1)}ms`,
    );
    expect(p95).toBeLessThanOrEqual(100);

    // Pause card 1, then stream a second card -> card 2 follows independently.
    const vp1 = card1.locator('.dw-preview-viewport');
    await vp1.evaluate(el => {
      el.scrollTop = 0;
      el.dispatchEvent(new Event('scroll'));
    });
    await expect(card1.locator('.dw-preview-follow-btn')).toBeVisible();

    await turn(page, [`// @dw:run ${TOKEN} #11`, 'return await mcp.sample.echo({ message: "card2-line-1'].join('\n'));
    const card2 = page.locator('main > div').nth(1).locator('.function-block:visible');
    await expect(card2.locator('.dw-preview-viewport')).toBeHidden();
    await card2.locator('.raw-toggle').click();
    await expect(card2.locator('.dw-preview-viewport')).toBeVisible();
    await expect(card2.locator('.dw-preview-follow-btn')).toBeHidden();
    await expect(card1.locator('.dw-preview-follow-btn')).toBeVisible();
    expect(lab.calls()).toHaveLength(0);
  });

  test('defaults live preview to Code view, not Raw, for dreamwalk.sh', async ({ lab }, info) => {
    const { page } = lab;
    await lab.connect();

    const card = await turn(
      page,
      [`// @dw:run ${TOKEN} #20 {"timeout_ms":5000}`, 'return await mcp.sh({ command: "echo code-default" });'].join(
        '\n',
      ),
    );
    const pre = card.locator('.xml-results-panel pre');
    await expect(card.locator('.dw-preview-viewport')).toBeHidden();
    await expect(card.locator('.raw-toggle')).toHaveText('View raw');
    await card.locator('.raw-toggle').click();
    await expect(card.locator('.function-params')).toBeHidden();
    await expect(card.locator('.dw-preview-viewport')).toBeVisible();
    await expect(pre).toHaveText('return await mcp.sh({ command: "echo code-default" });');
    await expect(card.locator('.dw-preview-tab[data-preview-view="code"]')).toHaveAttribute('aria-pressed', 'true');
    await expect(card.locator('.dw-preview-tab[data-preview-view="raw"]')).toHaveAttribute('aria-pressed', 'false');
    expect(lab.calls()).toHaveLength(0);
    await page.screenshot({ path: info.outputPath('live-code-default.png') });

    await card.locator('.dw-preview-tab[data-preview-view="raw"]').click();
    await expect(pre).toContainText('// @dw:run');
    expect(lab.calls()).toHaveLength(0);
  });

  test('renders single-panel toggle cleanly in dark theme', async ({ lab }, info) => {
    const { page } = lab;
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.evaluate(() => {
      document.documentElement.classList.add('dark');
      document.body.style.background = '#0a0a0a';
      document.body.style.color = '#ededed';
    });
    await lab.connect();

    const card = await turn(
      page,
      [
        `// @dw:run ${TOKEN} #30 {"timeout_ms":5000}`,
        'return await mcp.sample.echo({ message: "dark-mode-check" });',
        `// @dw:end ${TOKEN} #30`,
      ].join('\n'),
    );
    await card.locator('.expand-button').click();
    const params = card.locator('.function-params');
    const viewport = card.locator('.dw-preview-viewport');
    const rawToggle = card.locator('.raw-toggle');

    await expect(params).toBeVisible();
    await expect(params).toContainText('dark-mode-check');
    await expect(viewport).toBeHidden();
    await expect(rawToggle).toHaveText('View raw');
    await expect(card).toHaveClass(/theme-dark/);
    await page.screenshot({ path: info.outputPath('live-dark-default.png') });

    await rawToggle.click();
    await expect(params).toBeHidden();
    await expect(viewport).toBeVisible();
    await expect(rawToggle).toHaveText('Hide raw');
    expect(await rawToggle.evaluate(el => getComputedStyle(el).marginTop)).toBe('0px');
    await page.screenshot({ path: info.outputPath('live-dark-raw.png') });

    await rawToggle.click();
    await expect(params).toBeVisible();
    await expect(viewport).toBeHidden();
    expect(lab.calls()).toHaveLength(0);
  });
});
