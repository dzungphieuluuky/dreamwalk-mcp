import { chromium, expect, test as base, type Page } from '@playwright/test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import * as trailer from '../../pages/content/src/services/result-trailer';

export function attachmentPrompt(receipt: string) {
  expect(receipt).toMatch(/search/i);
  const matches = trailer.ATTACHMENT_PROMPTS.filter(prompt => receipt.includes(prompt));
  expect(matches).toHaveLength(1);
  expect(receipt.split(matches[0])).toHaveLength(2);
  return matches[0];
}

type Automation = {
  ambiguous?: boolean;
  autoExecute?: boolean;
  autoInsert?: boolean;
  autoSubmit?: boolean;
  sidebarVisible?: boolean;
  freshDefaults?: boolean;
};
type ProxyTransport = 'sse' | 'streamable-http' | 'websocket';
type Call = { name: string; args: Record<string, unknown>; start: number };
type Lab = {
  page: Page;
  worker: Awaited<ReturnType<typeof chromium.launchPersistentContext>>['serviceWorkers'] extends () => (infer W)[]
    ? W
    : never;
  origin: string;
  calls(): Call[];
  note(): string | undefined;
  startProxy(transport?: ProxyTransport, token?: string): Promise<string>;
  stopProxy(): Promise<void>;
  connect(transport?: ProxyTransport): Promise<void>;
};
const url = 'https://chatgpt.com/c/dreamwalk-local';

export const test = base.extend<{ lab: Lab; automation: Automation; provider: string }, { extensionDir: string }>({
  extensionDir: [resolve('dist'), { scope: 'worker' }],
  automation: [{}, { option: true }],
  provider: ['sample', { option: true }],
  lab: async ({ automation, provider, extensionDir: dist }, use, info) => {
    const root = mkdtempSync(join(tmpdir(), 'dreamwalk-brave-'));
    const log = info.outputPath('proxy.log');
    const record = join(root, 'calls.jsonl');
    const note = join(root, 'note.txt');
    const socket = createServer(connection => connection.destroy());
    let proxy: ReturnType<typeof spawn> | undefined;
    let context: Awaited<ReturnType<typeof chromium.launchPersistentContext>> | undefined;
    try {
      socket.listen(0, '127.0.0.1');
      await once(socket, 'listening');
      const port = (socket.address() as AddressInfo).port;
      const origin = 'http://127.0.0.1:' + port;
      const config = {
        mcpServers: Object.fromEntries(
          (automation.ambiguous ? [provider, 'second'] : [provider]).map(name => [
            name,
            { command: process.execPath, args: [resolve('tests/brave/server.mjs'), root, name] },
          ]),
        ),
      };
      mkdirSync(join(root, '.dreamwalk'));
      writeFileSync(join(root, '.dreamwalk/config.json'), JSON.stringify(config));
      context = await chromium.launchPersistentContext('', {
        executablePath: process.env.BRAVE_PATH || '/usr/bin/brave-browser',
        headless: true,
        viewport: { width: 1440, height: 950 },
        args: [
          '--disable-extensions-except=' + dist,
          '--load-extension=' + dist,
          '--disable-brave-update',
          '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
        ],
      });
      await context.route('**/*', route => {
        const target = new URL(route.request().url());
        if (target.href === url) return route.fulfill({ path: resolve('tests/brave/chat.html') });
        if (target.host === '127.0.0.1:' + port || target.protocol === 'chrome-extension:') return route.continue();
        return route.abort();
      });
      const worker =
        context.serviceWorkers().find(w => w.url().endsWith('/background.js')) ??
        (await context.waitForEvent('serviceworker', {
          predicate: w => w.url().endsWith('/background.js'),
          timeout: 10000,
        }));
      if (!automation.freshDefaults) {
        await worker.evaluate(
          async ({ origin, automation, sidebarVisible }) => {
            const delays = { autoExecuteDelay: 0, autoInsertDelay: 0, autoSubmitDelay: 0 };
            await chrome.storage.local.set({
              mcpServerUrl: origin + '/sse',
              'dreamwalk-ui-store': JSON.stringify({
                version: 0,
                state: {
                  sidebar: { isVisible: sidebarVisible, isMinimized: false, position: 'left', width: 320 },
                  preferences: {
                    ...automation,
                    ...delays,
                  },
                },
              }),
            });
          },
          {
            origin,
            sidebarVisible: automation.sidebarVisible ?? true,
            automation: {
              autoExecute: !!automation.autoExecute,
              autoInsert: !!automation.autoInsert,
              autoSubmit: !!automation.autoSubmit,
            },
          },
        );
      }
      await context.tracing.start({ screenshots: true, snapshots: true });
      const page = await context.newPage();
      page.on('pageerror', error => appendFileSync(info.outputPath('browser.log'), error.message + '\n'));
      page.on('console', msg => {
        if (msg.type() === 'error') appendFileSync(info.outputPath('browser.log'), msg.text() + '\n');
      });
      try {
        await page.goto(url);
        const expand = page.getByTitle('Expand sidebar', { exact: true });
        const settings = page.getByTitle('Server settings', { exact: true });
        if (!automation.freshDefaults && (automation.sidebarVisible ?? true)) {
          await expect(expand.or(settings).filter({ visible: true })).toBeVisible();
          if (await expand.isVisible()) await expand.click();
        } else {
          await expect(page.getByRole('button', { name: /MCP Settings -/ })).toBeVisible();
        }
        let logOffset = 0;
        const stopProxy = async () => {
          if (proxy && proxy.exitCode === null && proxy.signalCode === null) {
            const stopped = once(proxy, 'close');
            proxy.kill();
            const force = setTimeout(() => proxy?.kill('SIGKILL'), 2000);
            await stopped;
            clearTimeout(force);
          }
          proxy = undefined;
        };
        const startProxy = async (transport: ProxyTransport = 'sse', token?: string) => {
          await stopProxy();
          if (socket.listening) await new Promise<void>(done => socket.close(() => done()));
          logOffset = existsSync(log) ? readFileSync(log, 'utf8').length : 0;
          const outputTransport =
            transport === 'streamable-http' ? 'streamableHttp' : transport === 'websocket' ? 'ws' : 'sse';
          proxy = spawn(
            process.execPath,
            [
              'scripts/dreamwalk.mjs',
              '--host',
              '127.0.0.1',
              '--port',
              String(port),
              '--outputTransport',
              outputTransport,
            ],
            { env: { HOME: root, USERPROFILE: root, PATH: process.env.PATH, DREAMWALK_TOKEN: token } },
          );
          for (const stream of [proxy.stdout!, proxy.stderr!]) stream.on('data', data => appendFileSync(log, data));
          await expect
            .poll(() => existsSync(log) && readFileSync(log, 'utf8').slice(logOffset).includes('Listening on'))
            .toBe(true);
          return transport === 'streamable-http'
            ? origin + '/mcp'
            : transport === 'websocket'
              ? `ws://127.0.0.1:${port}/message`
              : origin + '/sse';
        };
        const connect = async (transport: ProxyTransport = 'sse') => {
          const endpoint = await startProxy(transport);
          await settings.click();
          if (transport !== 'sse') {
            await page.getByLabel('Connection Type').selectOption(transport);
          }
          await page.getByRole('textbox', { name: 'Server URI' }).fill(endpoint);
          await page.getByRole('button', { name: 'Save & Reconnect' }).click();
          await expect(page.getByText('Connected', { exact: true })).toBeVisible();
          await page.getByPlaceholder('Search tools...').fill('echo');
          await expect(page.getByRole('checkbox', { name: 'Enable echo' }).first()).toBeChecked();
        };
        await use({
          page,
          worker,
          origin,
          startProxy,
          stopProxy,
          connect,
          calls: () =>
            existsSync(record)
              ? readFileSync(record, 'utf8')
                  .trim()
                  .split('\n')
                  .map(line => JSON.parse(line))
              : [],
          note: () => (existsSync(note) ? readFileSync(note, 'utf8') : undefined),
        });
      } finally {
        if (info.status !== info.expectedStatus) {
          await Promise.all(
            context.pages().map(async (tab, index) => {
              if (tab.url() === 'about:blank') return;
              const name = tab === page ? 'failure.png' : `failure-tab-${index}.png`;
              await tab.screenshot({ path: info.outputPath(name), timeout: 3000 }).catch(() => {});
            }),
          );
          await context.tracing.stop({ path: info.outputPath('trace.zip') });
        }
      }
    } finally {
      if (socket.listening) socket.close();
      if (proxy && proxy.exitCode === null && proxy.signalCode === null) {
        const stopped = once(proxy, 'close');
        proxy.kill();
        const force = setTimeout(() => proxy?.kill('SIGKILL'), 2000);
        await stopped;
        clearTimeout(force);
      }
      await context?.close();
      if (existsSync(record)) writeFileSync(info.outputPath('calls.jsonl'), readFileSync(record));
      rmSync(root, { recursive: true, force: true });
    }
  },
});

export function call(name: string, id: number, message: string) {
  return [
    { type: 'function_call_start', name: 'sample.' + name, call_id: id },
    { type: 'parameter', key: 'message', value: message },
    { type: 'function_call_end', call_id: id },
  ]
    .map(row => JSON.stringify(row))
    .join('\n');
}

export async function turn(page: Page, text: string) {
  await page.locator('main').evaluate((main, text) => {
    const assistant = document.createElement('div');
    assistant.dataset.messageAuthorRole = 'assistant';
    const pre = document.createElement('pre');
    pre.textContent = text;
    assistant.append(pre);
    main.append(assistant);
  }, text);
  return page.locator('main > div').last().locator('.function-block:visible');
}

export async function turnAndRun(page: Page, text: string) {
  const cards = await turn(page, text);
  await cards.first().getByRole('button', { name: 'Run', exact: true }).click();
  return cards;
}

export async function restartWorker(extension: Page, worker: Lab['worker']) {
  const cdp = await extension.context().newCDPSession(extension);
  const registration = new Promise<string>(resolve => {
    cdp.on('ServiceWorker.workerVersionUpdated', ({ versions }) => {
      const current = versions.find(v => v.scriptURL === worker.url() && v.runningStatus === 'running');
      if (current) resolve(current.versionId);
    });
  });
  await cdp.send('ServiceWorker.enable');
  const versionId = await registration;
  const stopped = new Promise<void>(resolve => {
    cdp.on('ServiceWorker.workerVersionUpdated', ({ versions }) => {
      if (versions.some(v => v.versionId === versionId && v.runningStatus === 'stopped')) resolve();
    });
  });
  await cdp.send('ServiceWorker.stopWorker', { versionId });
  await stopped;
  await cdp.detach();
}
export async function openTrace({ page, worker }: Lab) {
  const panel = await page.context().newPage();
  await panel.goto(new URL('/options/trace.html', worker.url()).href);
  return panel;
}
