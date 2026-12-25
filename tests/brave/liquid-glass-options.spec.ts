import { expect, type Page } from '@playwright/test';
import { call, openTrace, test, turn, turnAndRun } from './fixture';

async function settleGlass(page: Page) {
  await page.evaluate(
    () =>
      new Promise<void>(done => {
        requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, 450)));
      }),
  );
}

test.describe('Liquid Glass Phase 1: Options, LocalBridge, Grant, Consent & Trace', () => {
  test('Options renders light/dark themes, reduced motion, single GlassActionButton, keyboard flow, and overflow safety', async ({
    lab,
  }, info) => {
    const { page, worker } = lab;
    const options = await page.context().newPage();
    await options.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' });
    await options.setViewportSize({ width: 1280, height: 900 });
    await options.goto(new URL('/options/index.html', worker.url()).href);

    // Light theme sync
    await expect(options.getByRole('heading', { name: 'Dreamwalk MCP' })).toBeVisible();
    await expect.poll(() => options.evaluate(() => document.body.dataset.theme)).toBe('light');
    await expect.poll(() => options.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(false);

    // Exactly ONE GlassActionButton on the Options screen (Save)
    const actionButtons = options.locator('[data-glass-host][data-glass-tempo="quick"]');
    await expect(actionButtons).toHaveCount(1);
    const saveBtn = options.getByRole('button', { name: 'Save', exact: true });
    await expect(saveBtn).toHaveAttribute('data-state', 'idle');

    // Verify no ancestor clips the floating droplet bleed (-m-4 p-4)
    const clippedAncestor = await saveBtn.evaluate(el => {
      let cur: HTMLElement | null = el.parentElement;
      while (cur && cur !== document.body) {
        const st = getComputedStyle(cur);
        if (st.overflowX !== 'visible' || st.overflowY !== 'visible') {
          return `${cur.tagName}.${cur.className} (${st.overflowX}/${st.overflowY})`;
        }
        cur = cur.parentElement;
      }
      return null;
    });
    expect(clippedAncestor).toBeNull();

    // Verify required accessible button names and native selects
    await expect(options.getByRole('button', { name: 'Open Trace', exact: true })).toBeVisible();
    await expect(options.getByRole('button', { name: /^(Allow access|Remove access)$/ })).toBeVisible();
    await expect(options.getByRole('button', { name: 'Add', exact: true })).toBeVisible();
    await expect(options.getByRole('button', { name: 'Change', exact: true })).toBeVisible();
    await expect(options.getByLabel('Transport')).toHaveJSProperty('tagName', 'SELECT');
    await expect(options.getByLabel('Send to')).toHaveJSProperty('tagName', 'SELECT');

    // Keyboard Tab navigation lands on glass controls with visible focus indicator
    await options.locator('body').click({ position: { x: 4, y: 4 } });
    let focusedOpenTrace = false;
    for (let i = 0; i < 12; i++) {
      await options.keyboard.press('Tab');
      const name = await options.evaluate(() => document.activeElement?.textContent?.trim() ?? '');
      if (name === 'Open Trace') {
        focusedOpenTrace = true;
        break;
      }
    }
    expect(focusedOpenTrace).toBe(true);
    const openTraceFocusStyle = await options.getByRole('button', { name: 'Open Trace', exact: true }).evaluate(el => {
      const st = getComputedStyle(el);
      return { outlineStyle: st.outlineStyle, boxShadow: st.boxShadow };
    });
    expect(openTraceFocusStyle.outlineStyle !== 'none' || openTraceFocusStyle.boxShadow !== 'none').toBe(true);

    // Move focus away before clean screenshots
    await options.locator('body').click({ position: { x: 4, y: 4 } });
    await options.screenshot({ path: info.outputPath('options-light.png'), fullPage: true });

    // Live dark theme flip
    await options.emulateMedia({ colorScheme: 'dark' });
    await expect.poll(() => options.evaluate(() => document.body.dataset.theme)).toBe('dark');
    await expect.poll(() => options.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(true);
    await settleGlass(options);
    await options.screenshot({ path: info.outputPath('options-dark.png'), fullPage: true });

    // Reduced motion check & screenshot
    await options.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
    await expect.poll(() => options.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches)).toBe(true);
    await settleGlass(options);
    await options.screenshot({ path: info.outputPath('options-reduced-motion.png'), fullPage: true });

    // GlassActionButton Save: idle -> success (Saved) -> reset on key change
    await lab.connect('sse');
    const urlInput = options.getByPlaceholder('http://localhost:3006/sse');
    await urlInput.fill(`${lab.origin}/sse`);
    await saveBtn.click();
    await expect(saveBtn).toHaveAttribute('data-state', 'success');
    await expect(saveBtn).toContainText('Saved');
    await settleGlass(options);
    await options.screenshot({ path: info.outputPath('options-save-success.png'), fullPage: true });

    // Changing input resets GlassActionButton back to idle immediately via resetKey
    await urlInput.fill('http://127.0.0.1:1/sse');
    await expect(saveBtn).toHaveAttribute('data-state', 'idle');

    // GlassActionButton Save: simulated failure -> error label + McpDiagnosisCard visible
    await options.evaluate(() => {
      const orig = chrome.runtime.sendMessage.bind(chrome.runtime);
      chrome.runtime.sendMessage = ((msg: { type?: string }, ...rest: unknown[]) => {
        if (msg?.type === 'mcp:update-server-config') {
          return Promise.resolve({
            type: 'mcp:update-server-config',
            success: false,
            error: 'Connection refused: ECONNREFUSED 127.0.0.1:1',
          });
        }
        return (orig as (...args: unknown[]) => unknown)(msg, ...rest);
      }) as typeof chrome.runtime.sendMessage;
    });
    await saveBtn.click();
    await expect(saveBtn).toHaveAttribute('data-state', 'idle');
    await expect(saveBtn).toContainText('Save failed — retry');
    await expect(options.getByText(/Raw error/i)).toBeVisible();
    await expect(saveBtn).not.toContainText('Saved');
    await settleGlass(options);
    await options.screenshot({ path: info.outputPath('options-save-error.png'), fullPage: true });

    await options.close();
  });

  test('LocalBridge GlassTabs switches modes with arrow keys and persists to storage', async ({ lab }, info) => {
    const { page, worker } = lab;
    const options = await page.context().newPage();
    await options.emulateMedia({ colorScheme: 'light' });
    await options.goto(new URL('/options/index.html', worker.url()).href);

    const tabs = options.getByLabel('Local bridge mode');
    await expect(tabs).toBeVisible();
    const offTab = tabs.getByRole('radio', { name: 'Off' }).or(tabs.getByRole('tab', { name: 'Off' }));
    const loopbackTab = tabs.getByRole('radio', { name: 'Loopback' }).or(tabs.getByRole('tab', { name: 'Loopback' }));
    const nativeTab = tabs.getByRole('radio', { name: 'Native' }).or(tabs.getByRole('tab', { name: 'Native' }));

    await expect(offTab).toBeVisible();
    await expect(loopbackTab).toBeVisible();
    await expect(nativeTab).toBeVisible();

    // Stub chrome.permissions.request so headless Brave doesn't hang on an interactive dialog
    await options.evaluate(() => {
      chrome.permissions.request = async () => true;
    });

    // Arrow-key switch from Off -> Loopback
    await offTab.focus();
    await options.keyboard.press('ArrowRight');
    await expect(loopbackTab).toBeFocused();
    await options.keyboard.press('Space');

    await expect
      .poll(async () => (await worker.evaluate(() => chrome.storage.local.get('mcpBridgeMode'))).mcpBridgeMode)
      .toBe('loopback');

    const bridgeCard = options.locator('section', { hasText: 'Local MCP bridge' });
    await expect(bridgeCard.locator('[data-policy-state]')).toBeVisible();
    await expect(options.getByRole('button', { name: 'Copy pairing token', exact: true })).toBeVisible();
    await settleGlass(options);
    await bridgeCard.screenshot({ path: info.outputPath('local-bridge-loopback-light.png') });

    // Switch via arrow key to Native
    await loopbackTab.focus();
    await options.keyboard.press('ArrowRight');
    await expect(nativeTab).toBeFocused();
    await options.keyboard.press('Enter');
    await expect
      .poll(async () => (await worker.evaluate(() => chrome.storage.local.get('mcpBridgeMode'))).mcpBridgeMode)
      .toBe('native');

    // Reload and confirm persistence
    await options.reload();
    await expect(
      options.locator('section', { hasText: 'Local MCP bridge' }).locator('[data-policy-state]'),
    ).toBeVisible();
    await options.emulateMedia({ colorScheme: 'dark' });
    await expect.poll(() => options.evaluate(() => document.body.dataset.theme)).toBe('dark');
    await settleGlass(options);
    await options
      .locator('section', { hasText: 'Local MCP bridge' })
      .screenshot({ path: info.outputPath('local-bridge-native-dark.png') });

    await options.close();
  });

  test('Grant and Consent popups render GlassActionButton/GlassButton in light & dark with error state on decline', async ({
    lab,
  }, info) => {
    const { page, worker } = lab;
    const popup = await page.context().newPage();
    await popup.setViewportSize({ width: 460, height: 320 });

    // Grant — light & dark
    await popup.emulateMedia({ colorScheme: 'light' });
    await popup.goto(new URL('/options/index.html#grant', worker.url()).href);
    await expect(popup.getByRole('heading', { name: 'Allow browser access' })).toBeVisible();
    const grantAllow = popup.getByRole('button', { name: 'Allow', exact: true });
    const grantNotNow = popup.getByRole('button', { name: 'Not now', exact: true });
    await expect(grantAllow).toBeVisible();
    await expect(grantNotNow).toBeVisible();

    const grantHeights = await Promise.all([grantAllow.boundingBox(), grantNotNow.boundingBox()]);
    expect(grantHeights[0] && grantHeights[1]).toBeTruthy();
    expect(Math.abs(grantHeights[0]!.height - grantHeights[1]!.height)).toBeLessThanOrEqual(2);
    expect(grantHeights[0]!.x - (grantHeights[1]!.x + grantHeights[1]!.width)).toBeGreaterThanOrEqual(8);

    await popup.screenshot({ path: info.outputPath('grant-light.png') });

    await popup.emulateMedia({ colorScheme: 'dark' });
    await expect.poll(() => popup.evaluate(() => document.body.dataset.theme)).toBe('dark');
    await settleGlass(popup);
    await popup.screenshot({ path: info.outputPath('grant-dark.png') });

    // Decline path shows GlassActionButton error label + message
    await popup.evaluate(() => {
      chrome.permissions.request = async () => false;
    });
    await grantAllow.click();
    await expect(grantAllow).toContainText('Try again');
    await expect(popup.getByText(/Access was not allowed/)).toBeVisible();
    await settleGlass(popup);
    await popup.screenshot({ path: info.outputPath('grant-declined-dark.png') });
    await popup.close();

    // Consent — fresh page because Root() reads location.hash once on mount
    const consentPage = await page.context().newPage();
    await consentPage.setViewportSize({ width: 460, height: 320 });
    await consentPage.emulateMedia({ colorScheme: 'light' });
    await consentPage.goto(new URL('/options/index.html#consent', worker.url()).href);
    await expect(consentPage.getByRole('heading', { name: 'Share anonymous usage statistics?' })).toBeVisible();
    const consentAllow = consentPage.getByRole('button', { name: 'Allow', exact: true });
    const consentNotNow = consentPage.getByRole('button', { name: 'Not now', exact: true });
    await expect(consentAllow).toBeVisible();
    await expect(consentNotNow).toBeVisible();
    const consentHeights = await Promise.all([consentAllow.boundingBox(), consentNotNow.boundingBox()]);
    expect(consentHeights[0] && consentHeights[1]).toBeTruthy();
    expect(Math.abs(consentHeights[0]!.height - consentHeights[1]!.height)).toBeLessThanOrEqual(2);
    expect(consentHeights[0]!.x - (consentHeights[1]!.x + consentHeights[1]!.width)).toBeGreaterThanOrEqual(8);
    await settleGlass(consentPage);
    await consentPage.screenshot({ path: info.outputPath('consent-light.png') });

    await consentPage.emulateMedia({ colorScheme: 'dark' });
    await expect.poll(() => consentPage.evaluate(() => document.body.dataset.theme)).toBe('dark');
    await settleGlass(consentPage);
    await consentPage.screenshot({ path: info.outputPath('consent-dark.png') });

    await consentPage.close();
  });

  test.describe('Trace GlassTabs filter & narrow 200% zoom reflow', () => {
    test.use({ automation: { autoExecute: true } });

    test('Trace All vs Issues filter and zero horizontal overflow at 400x840 zoom 2', async ({ lab }, info) => {
      await lab.connect('sse');
      const panel = await openTrace(lab);
      await panel.setViewportSize({ width: 400, height: 840 });

      // Clean turn (no issues)
      await turnAndRun(lab.page, call('echo', 1, 'clean-call'));
      await expect(panel.locator('summary')).toHaveText(['Call 1 · Execution succeeded']);

      const filterTabs = panel.getByLabel('Filter trace events');
      const allTab = filterTabs.getByRole('radio', { name: 'All' }).or(filterTabs.getByRole('tab', { name: 'All' }));
      const issuesTab = filterTabs
        .getByRole('radio', { name: 'Issues' })
        .or(filterTabs.getByRole('tab', { name: 'Issues' }));

      await issuesTab.click();
      await expect(panel.getByText('No issues recorded for this turn.')).toBeVisible();
      await allTab.click();
      await expect(panel.locator('summary')).toHaveText(['Call 1 · Execution succeeded']);

      // Mixed turn: one passing call + one failing call
      await lab.page
        .locator('main > div')
        .first()
        .evaluate(el => el.remove());
      await panel.getByRole('button', { name: 'Clear history' }).click();
      await expect(panel.getByText(/No recent activity/)).toBeVisible();

      await turn(lab.page, call('echo', 10, 'ok') + '\n' + call('fail', 11, 'boom'));
      await expect(panel.locator('summary')).toHaveText(['Call 1 · Execution succeeded', 'Call 2 · Execution failed']);

      await panel.emulateMedia({ colorScheme: 'light' });
      await expect.poll(() => panel.evaluate(() => document.body.dataset.theme)).toBe('light');
      await settleGlass(panel);
      // Verify breathing room between GlassTabs and metadata paragraph below it
      const spacing = await panel.evaluate(() => {
        const tabs = document.querySelector('[aria-label="Filter trace events"]');
        const meta = document.querySelector('main > p');
        if (!tabs || !meta) return -1;
        return meta.getBoundingClientRect().top - tabs.getBoundingClientRect().bottom;
      });
      expect(spacing).toBeGreaterThanOrEqual(8);
      await panel.screenshot({ path: info.outputPath('trace-all-light.png'), fullPage: true });

      await issuesTab.click();
      await expect(panel.locator('summary')).toHaveText(['Call 2 · Execution failed']);
      await settleGlass(panel);
      await panel.screenshot({ path: info.outputPath('trace-issues-light.png'), fullPage: true });

      // Dark mode + narrow 400x840 at 200% zoom -> zero horizontal overflow
      await panel.emulateMedia({ colorScheme: 'dark' });
      await expect.poll(() => panel.evaluate(() => document.body.dataset.theme)).toBe('dark');
      await panel.evaluate(() => (document.body.style.zoom = '2'));
      await settleGlass(panel);
      expect(await panel.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await panel.screenshot({ path: info.outputPath('trace-issues-dark-zoom.png'), fullPage: true });

      await allTab.click();
      await settleGlass(panel);
      expect(await panel.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await panel.screenshot({ path: info.outputPath('trace-all-dark-zoom.png'), fullPage: true });

      await panel.close();
    });
  });

  test('MCP Popover GlassButtonGroup avoids UA button styles and ignores .dark ancestor class', async ({
    lab,
  }, info) => {
    const { page } = lab;
    await lab.connect('sse');
    await page.emulateMedia({ colorScheme: 'light' });
    await page.evaluate(() => {
      document.body.style.backgroundColor = '#fff';
      document.body.style.color = '#181818';
    });

    await page.getByRole('button', { name: /MCP Settings -/ }).click();
    const popover = page.locator('#mcp-popover-portal .mcp-popover');
    await expect(popover).toBeVisible();
    // Put .dark on the portal ancestor (themeDetector intentionally treats html/body .dark as a host theme hint)
    // to verify popover-glass.css keys strictly off [data-ma-theme="dark"].
    await page.evaluate(() => {
      document.getElementById('mcp-popover-portal')?.classList.add('dark');
    });
    await expect(page.locator('html')).toHaveAttribute('data-ma-theme', 'light');
    await expect(popover).toHaveAttribute('data-ma-theme', 'light');
    await settleGlass(page);

    const statusGroup = popover.getByRole('toolbar', { name: 'Connection actions' });
    const actionsGroup = popover.getByRole('toolbar', { name: 'Instruction actions' });
    const reconnectBtn = statusGroup.getByRole('button', { name: 'Reconnect', exact: true });
    const copyBtn = actionsGroup.getByRole('button', { name: 'Copy', exact: true });

    const readGroupStyles = async () =>
      popover.evaluate(() => {
        const c = document.createElement('canvas');
        c.width = 1;
        c.height = 1;
        const ctx = c.getContext('2d')!;
        const sample = (css: string) => {
          ctx.clearRect(0, 0, 1, 1);
          ctx.fillStyle = css;
          ctx.fillRect(0, 0, 1, 1);
          const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
          return {
            rgba: a === 0 ? 'rgba(0, 0, 0, 0)' : `rgb(${r}, ${g}, ${b})`,
            luma: (0.299 * r + 0.587 * g + 0.114 * b) / 255,
            alpha: a,
          };
        };
        const statusGrp = document.querySelector(
          '#mcp-popover-portal [aria-label="Connection actions"]',
        ) as HTMLElement;
        const reconnect = Array.from(statusGrp.querySelectorAll('button')).find(
          b => b.textContent?.trim() === 'Reconnect',
        )!;
        const actionsGrp = document.querySelector(
          '#mcp-popover-portal [aria-label="Instruction actions"]',
        ) as HTMLElement;
        const copy = Array.from(actionsGrp.querySelectorAll('button')).find(b => b.textContent?.trim() === 'Copy')!;
        const pick = (el: Element) => {
          const st = getComputedStyle(el);
          const bg = sample(st.backgroundColor);
          const fg = sample(st.color);
          return {
            bg: bg.rgba,
            bgAlpha: bg.alpha,
            bgLuma: bg.luma,
            fgLuma: fg.luma,
            borderTopWidth: st.borderTopWidth,
          };
        };
        return {
          statusGroup: pick(statusGrp),
          reconnect: pick(reconnect),
          copy: pick(copy),
        };
      });

    const lightStyles = await readGroupStyles();

    for (const item of [lightStyles.reconnect, lightStyles.copy]) {
      expect(item.bg).toBe('rgba(0, 0, 0, 0)');
      expect(item.borderTopWidth).toBe('0px');
      expect(item.fgLuma).toBeLessThan(0.2);
    }
    expect(lightStyles.statusGroup.fgLuma).toBeLessThan(0.2);
    expect(lightStyles.statusGroup.bgAlpha === 0 || lightStyles.statusGroup.bgLuma > 0.85).toBe(true);
    await expect(reconnectBtn).toBeVisible();
    await expect(copyBtn).toBeVisible();
    await page.screenshot({ path: info.outputPath('popover-light-host-dark-class.png'), animations: 'disabled' });

    // Flip host luminance to dark and confirm popover glass switches cleanly without UA button bleed
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.evaluate(() => {
      document.body.style.backgroundColor = '#181818';
      document.body.style.color = '#fff';
    });
    await expect(page.locator('html')).toHaveAttribute('data-ma-theme', 'dark');
    await expect(popover).toHaveAttribute('data-ma-theme', 'dark');
    await settleGlass(page);

    const darkStyles = await readGroupStyles();

    for (const item of [darkStyles.reconnect, darkStyles.copy]) {
      expect(item.bg).toBe('rgba(0, 0, 0, 0)');
      expect(item.borderTopWidth).toBe('0px');
      expect(item.fgLuma).toBeGreaterThan(0.85);
    }
    expect(darkStyles.statusGroup.fgLuma).toBeGreaterThan(0.85);
    await page.screenshot({ path: info.outputPath('popover-dark.png'), animations: 'disabled' });
  });

  test('Sidebar Save & Reconnect GlassActionButton reports failure, resets on edit, and recovers', async ({
    lab,
  }, info) => {
    const { page } = lab;
    await lab.connect('sse');
    await page.emulateMedia({ colorScheme: 'light' });
    await page.evaluate(() => {
      document.body.style.backgroundColor = '#fff';
      document.body.style.color = '#181818';
    });

    await page.getByTitle('Server settings', { exact: true }).click();
    await expect(page.getByText('Server Configuration', { exact: true })).toBeVisible();

    const uriInput = page.getByRole('textbox', { name: 'Server URI' });
    const saveBtn = page.getByRole('button', { name: 'Save & Reconnect', exact: true });
    await expect(saveBtn).toBeVisible();

    await uriInput.fill('http://127.0.0.1:1/sse');
    await saveBtn.click();

    await expect(saveBtn).toHaveAttribute('data-state', 'idle', { timeout: 10_000 });
    await expect(saveBtn).toContainText('Failed — retry', { timeout: 10_000 });
    await expect(saveBtn).not.toContainText('Connected');
    await expect(page.getByText('Server Configuration', { exact: true })).toBeVisible();
    await settleGlass(page);
    await page.screenshot({ path: info.outputPath('sidebar-server-config-error-light.png'), animations: 'disabled' });

    await page.emulateMedia({ colorScheme: 'dark' });
    await page.evaluate(() => {
      document.body.style.backgroundColor = '#181818';
      document.body.style.color = '#fff';
    });
    await settleGlass(page);
    await page.screenshot({ path: info.outputPath('sidebar-server-config-error-dark.png'), animations: 'disabled' });

    // Editing URI triggers resetKey -> button returns to idle label
    await page.emulateMedia({ colorScheme: 'light' });
    await page.evaluate(() => {
      document.body.style.backgroundColor = '#fff';
      document.body.style.color = '#181818';
    });
    await uriInput.fill(`${lab.origin}/sse`);
    await expect(saveBtn).toContainText('Save & Reconnect');
    await expect(saveBtn).not.toContainText('Failed — retry');

    await saveBtn.click();
    await expect(page.getByText('Server Configuration', { exact: true })).toBeHidden({ timeout: 10_000 });
    await expect(page.getByText('Connected', { exact: true })).toBeVisible({ timeout: 10_000 });
  });
});
