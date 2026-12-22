import { expect, type Page } from '@playwright/test';
import { writeFileSync, readFileSync } from 'node:fs';
import { call, openTrace, test, turn } from './fixture';

if (process.env.DW_AUDIT) {
  test('shared sidebar loads on each simulated adapter origin', async ({ lab }, info) => {
    test.setTimeout(150000);
    const hosts = [
      'chatgpt.com',
      'gemini.google.com/app',
      'claude.ai/new',
      'grok.com',
      'www.perplexity.ai',
      'aistudio.google.com/prompts/new_chat',
      'openrouter.ai/chat',
      'chat.deepseek.com',
      't3.chat',
      'chat.mistral.ai/chat',
      'github.com/copilot',
      'www.kimi.com',
      'chat.qwen.ai',
      'chat.z.ai',
    ];
    for (const host of hosts) {
      const url = new URL('https://' + host);
      const tab = await lab.page.context().newPage();
      await tab.route(url.href, route => route.fulfill({ path: 'tests/brave/chat.html' }));
      await tab.goto(url.href);
      const controls = tab
        .getByTitle('Expand sidebar', { exact: true })
        .or(tab.getByTitle('Server settings', { exact: true }));
      await expect.soft(controls.filter({ visible: true }), host).toBeVisible({ timeout: 6000 });
      await tab.screenshot({ path: info.outputPath(url.host + '.png'), animations: 'disabled' });
      await tab.close();
    }
  });

  test('collect accessibility findings for the extension surfaces', async ({ lab }, info) => {
    test.setTimeout(90000);
    const { page, worker } = lab;
    const axe = readFileSync(process.env.DW_AUDIT!, 'utf8');
    const inspect = async (tab: Page, name: string, selector?: string) => {
      await tab.screenshot({ path: info.outputPath(name + '.png'), animations: 'disabled' });
      if (!(await tab.evaluate(() => 'axe' in window))) await tab.evaluate(axe);
      const result = await tab.evaluate(async selector => {
        const audit = window as Window & {
          axe?: {
            run: (
              root: Element | Document,
              options: object,
            ) => Promise<{ violations: unknown[]; passes: unknown[]; incomplete: unknown[] }>;
          };
        };
        const root = selector ? document.querySelector(selector) : document;
        if (!root) throw Error('Missing audit surface ' + selector);
        const { violations, passes, incomplete } = await audit.axe!.run(root, {
          runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] },
        });
        return { violations, passes: passes.length, incomplete };
      }, selector);
      expect(result.passes).toBeGreaterThan(0);
      writeFileSync(info.outputPath(name + '.json'), JSON.stringify(result, null, 2));
      expect.soft(result.violations, name).toEqual([]);
    };
    await inspect(page, 'setup', '#mcp-sidebar-shadow-host');
    await lab.connect();
    await inspect(page, 'tools', '#mcp-sidebar-shadow-host');
    const card = await turn(page, call('fail', 1, 'audit'));
    await card.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(card.getByRole('status')).toHaveText('sample.fail failed');
    await inspect(page, 'error-card', 'main > div');
    await page.getByRole('button', { name: /MCP Settings -/ }).click();
    await expect(page.locator('#command-guardrail-toggle')).not.toBeChecked();
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(page.locator('html')).toHaveAttribute('data-ma-theme', 'dark');
    await inspect(page, 'warning-dark', '.mcp-popover');
    await page.getByText('Command Guardrail', { exact: true }).click();
    await expect(page.locator('#command-guardrail-toggle')).toBeChecked();
    await page.emulateMedia({ colorScheme: 'light' });
    await inspect(page, 'popover', '.mcp-popover');
    const options = await page.context().newPage();
    await options.goto(new URL('/options/index.html', worker.url()).href);
    await expect(options.getByRole('combobox', { name: 'Transport' })).toBeVisible();
    await expect(options.getByRole('combobox', { name: 'Send to' })).toBeVisible();
    await inspect(options, 'options');
    const panel = await openTrace(lab);
    await expect(panel.locator('summary')).toContainText('Execution failed');
    await expect(panel.getByText('Known execution outcomes · 1 of 1')).toBeVisible();
    await panel.setViewportSize({ width: 360, height: 820 });
    await inspect(panel, 'trace');
    await panel.emulateMedia({ colorScheme: 'dark' });
    await expect(panel.locator('html')).toHaveClass(/dark/);
    await inspect(panel, 'trace-dark');
  });
}
