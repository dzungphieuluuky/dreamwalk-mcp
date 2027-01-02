import { expect } from '@playwright/test';
import { test, turn, turnAndRun } from './fixture';

const TOKEN = '7K2M9Q';
const V1_BUILTIN_HASHES = {
  'dreamwalk.read': 'df3e535507b7fe76',
  'dreamwalk.edit': '5a9d60996e1c9a3a',
  'dreamwalk.sh': '395629d00c413ea6',
  'dreamwalk.search': 'bd611ac48779403d',
};

function envelope(header: Record<string, unknown>, body?: string) {
  const lines = [`@@DW_CALL ${TOKEN} ${JSON.stringify(header)}`];
  if (body !== undefined) lines.push(body);
  lines.push(`@@DW_END ${TOKEN} ${header.id}`);
  return ['~~~text', ...lines, '~~~'].join('\n');
}

test.describe('Step 4: builtin v1 -> v2 upgrade migration', () => {
  test.use({ automation: { autoExecute: false, autoInsert: false, autoSubmit: false } });

  test('migrates v1 builtin hashes without disabling enabled tools or re-enabling disabled sh', async ({
    lab,
  }, info) => {
    const { page, worker } = lab;

    await worker.evaluate(async v1Hashes => {
      await chrome.storage.local.remove([
        'mcp_tool_preferences_by_scope',
        'mcp_tool_migrated_scope',
        'mcp_tool_active_scope',
      ]);
      await chrome.storage.local.set({
        mcp_tool_hashes: v1Hashes,
        mcp_tool_enablement: ['dreamwalk.read', 'dreamwalk.edit', 'dreamwalk.search'],
        mcp_tool_known: ['dreamwalk.read', 'dreamwalk.edit', 'dreamwalk.sh', 'dreamwalk.search'],
      });
    }, V1_BUILTIN_HASHES);

    await lab.connect('streamable-http');

    const searchInput = page.getByPlaceholder('Search tools...');
    for (const tool of ['read', 'edit', 'search'] as const) {
      await searchInput.fill(tool);
      await expect(page.getByRole('checkbox', { name: `Enable ${tool}` }).first()).toBeChecked();
    }
    await searchInput.fill('sh');
    await expect(page.getByRole('checkbox', { name: 'Enable sh' }).first()).not.toBeChecked();
    await searchInput.fill('');

    const storageState = await worker.evaluate(async () =>
      chrome.storage.local.get(['mcp_tool_preferences_by_scope', 'mcp_tool_active_scope']),
    );
    const activeScope = storageState.mcp_tool_active_scope as string | undefined;
    expect(activeScope).toBeTruthy();
    const byScope = storageState.mcp_tool_preferences_by_scope as
      Record<string, { hashes?: Record<string, string> }> | undefined;
    const scopeHashes = byScope?.[activeScope!]?.hashes ?? {};
    for (const [name, v1Hash] of Object.entries(V1_BUILTIN_HASHES)) {
      expect(scopeHashes[name], `${name} should be upgraded from v1 hash`).toBeTruthy();
      expect(scopeHashes[name], `${name} must not retain v1 hash`).not.toBe(v1Hash);
    }

    const schemaCard = await turnAndRun(
      page,
      envelope({ id: 1, tool: 'get_tool_schema', names: ['dreamwalk.read', 'dreamwalk.search'] }),
    );
    await expect(schemaCard.getByRole('status')).toHaveText('get_tool_schema finished');
    await schemaCard.getByRole('button', { name: 'Show details', exact: true }).click();
    const schemaPre = schemaCard.locator('.result-pre');
    await expect(schemaPre).not.toContainText('Example:');
    await expect(schemaPre).not.toContainText('outputSchema');
    await expect(schemaPre).toContainText('Returns');
    await expect(schemaPre).toContainText('"default": 65536');
    await expect(schemaPre).toContainText('"default": 50');
    expect(lab.calls()).toEqual([]);

    const invalidSearch = [
      '~~~text',
      '@@DW_CALL UPGRAD {"id":2,"tool":"dreamwalk.search","query":"foo","max_results":"not-a-number"}',
      '@@DW_END UPGRAD 2',
      '~~~',
    ].join('\n');
    const searchCard = await turn(page, invalidSearch);
    await expect(searchCard).toContainText(/max_results/i);
    await expect(searchCard.locator('.execute-button')).toHaveCount(0);
    expect(lab.calls()).toEqual([]);

    const shCard = await turn(page, envelope({ id: 3, tool: 'dreamwalk.sh', timeout_ms: 30000 }, 'echo hi'));
    await shCard.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(shCard.getByRole('status')).toHaveText('dreamwalk.sh failed');
    await shCard.getByRole('button', { name: 'Show details', exact: true }).click();
    await expect(shCard.locator('.function-result-error')).toContainText('Tool "dreamwalk.sh" is disabled');
    expect(lab.calls()).toEqual([]);

    await page.screenshot({ path: info.outputPath('builtin-upgrade-migration.png') });
  });
});
