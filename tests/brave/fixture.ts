import { chromium, expect, test as base, type BrowserContext, type Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { connect as tcpConnect, createServer, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';

import * as trailer from '../../pages/content/src/services/result-trailer';
import { launchFirefoxExtensionContext, type FirefoxExtensionSession } from './firefox-rdp';

export const isFirefox = process.env.DW_BROWSER === 'firefox';

const firefoxSessions = new Map<string, FirefoxExtensionSession>();

export function attachmentPrompt(receipt: string) {
  const matches = trailer.ATTACHMENT_PROMPTS.filter(prompt => receipt.includes(prompt));
  expect(matches).toHaveLength(1);
  expect(receipt.split(matches[0])).toHaveLength(2);
  return matches[0];
}

type Automation = {
  ambiguous?: boolean;
  autoExecute?: boolean;
  autoInsert?: boolean;
  resultDelivery?: 'attachment' | 'adaptive' | 'inline';
  autoSubmit?: boolean;
  sidebarVisible?: boolean;
  freshDefaults?: boolean;
};
type ProxyTransport = 'streamable-http';
type Call = { name: string; args: Record<string, unknown>; start: number };
type ExtensionWorker = Awaited<
  ReturnType<typeof chromium.launchPersistentContext>
>['serviceWorkers'] extends () => (infer W)[]
  ? W
  : never;
type Lab = {
  page: Page;
  worker: ExtensionWorker;
  origin: string;
  calls(): Call[];
  note(): string | undefined;
  stateDbPath(): string;
  startProxy(transport?: ProxyTransport, token?: string): Promise<string>;
  stopProxy(): Promise<void>;
  connect(transport?: ProxyTransport): Promise<void>;
};
type RouteEntry = {
  url: Parameters<BrowserContext['route']>[0];
  handler: Parameters<BrowserContext['route']>[1];
};
type WorkerLab = {
  context: BrowserContext;
  firefoxSession?: FirefoxExtensionSession;
  parked: Page;
  extensionId: string;
  workerUrl: string;
  root: string;
  port: number;
  origin: string;
  activeRouting: { allowedPorts: Set<number> };
  visitedOrigins: Set<string>;
  origRoute: BrowserContext['route'];
  origUnroute: BrowserContext['unroute'];
  activeLogPath: string | undefined;
  warmBanner: string;
  warmAlive: boolean;
  hasRunTest: boolean;
  ensureWarmProxy(): Promise<void>;
  stopWarmProxy(): Promise<void>;
  openWarmGate(): void;
  closeWarmGate(): void;
};

const url = 'https://chatgpt.com/c/dreamwalk-local';
const BASELINE_ORIGINS = [
  'https://chatgpt.com',
  'https://www.google.com',
  'https://gemini.google.com',
  'https://aistudio.google.com',
  'https://claude.ai',
];

async function allocatePort(): Promise<number> {
  const socket = createServer(connection => connection.destroy());
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const port = (socket.address() as AddressInfo).port;
  await new Promise<void>(done => socket.close(() => done()));
  return port;
}

function writeProxyConfig(root: string, provider: string, ambiguous: boolean, eagerTools?: string[]) {
  const config = {
    eagerTools,
    mcpServers: Object.fromEntries(
      (ambiguous ? [provider, 'second'] : [provider]).map(name => [
        name,
        { command: process.execPath, args: [resolve('tests/brave/server.mjs'), root, name] },
      ]),
    ),
  };
  mkdirSync(join(root, '.dreamwalk'), { recursive: true });
  writeFileSync(join(root, '.dreamwalk/config.json'), JSON.stringify(config));
}

function resetWorkspaceFiles(root: string) {
  for (const name of ['calls.jsonl', 'note.txt', 'calculator.cjs', 'addition.test.cjs']) {
    rmSync(join(root, name), { force: true });
  }
}

function endpointFor(origin: string, _port: number, _transport: ProxyTransport): string {
  return origin + '/mcp';
}

async function stopProcess(proc: ChildProcess | undefined) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  const stopped = once(proc, 'close');
  proc.kill();
  const force = setTimeout(() => proc.kill('SIGKILL'), 2000);
  await stopped;
  clearTimeout(force);
}

async function spawnProxyProcess(options: {
  root: string;
  port: number;
  transport: ProxyTransport;
  token?: string;
  onData: (chunk: Buffer) => void;
}): Promise<{ proc: ChildProcess; banner: string }> {
  let startupBuf = '';
  const stubBinDir = join(options.root, '.dw-test-bin');
  const stubRtk = join(stubBinDir, 'rtk');
  if (!existsSync(stubRtk)) {
    mkdirSync(stubBinDir, { recursive: true });
    writeFileSync(stubRtk, '#!/bin/sh\necho "rtk 1.0.0-fixture"\n');
    chmodSync(stubRtk, 0o755);
  }
  const proxyPath = process.env.PATH ? `${process.env.PATH}${delimiter}${stubBinDir}` : stubBinDir;
  const proc = spawn(
    process.execPath,
    ['scripts/dreamwalk.mjs', '--host', '127.0.0.1', '--port', String(options.port)],
    { env: { HOME: options.root, USERPROFILE: options.root, PATH: proxyPath, DREAMWALK_TOKEN: options.token } },
  );
  const onChunk = (data: Buffer) => {
    startupBuf += data.toString('utf8');
    options.onData(data);
  };
  for (const stream of [proc.stdout!, proc.stderr!]) stream.on('data', onChunk);
  await expect.poll(() => startupBuf.includes('Listening on'), { timeout: 20_000 }).toBe(true);
  return { proc, banner: startupBuf };
}

function getLiveWorker(context: BrowserContext): ExtensionWorker | undefined {
  return context.serviceWorkers().find(w => w.url().endsWith('/background.js')) as ExtensionWorker | undefined;
}

async function stopExtensionWorker(parked: Page, workerUrl: string) {
  const cdp = await parked.context().newCDPSession(parked);
  try {
    let versionId: string | undefined;
    let resolveRunning: ((id: string) => void) | undefined;
    let resolveStopped: (() => void) | undefined;
    const runningPromise = new Promise<string>(done => {
      resolveRunning = done;
    });
    const stoppedPromise = new Promise<void>(done => {
      resolveStopped = done;
    });
    cdp.on('ServiceWorker.workerVersionUpdated', ({ versions }) => {
      const current = versions.find(v => v.scriptURL === workerUrl && v.runningStatus === 'running');
      if (current && resolveRunning) {
        const done = resolveRunning;
        resolveRunning = undefined;
        done(current.versionId);
      }
      if (
        versionId &&
        versions.some(v => v.versionId === versionId && v.runningStatus === 'stopped') &&
        resolveStopped
      ) {
        const done = resolveStopped;
        resolveStopped = undefined;
        done();
      }
    });
    await cdp.send('ServiceWorker.enable');
    const runningTimeout = new Promise<undefined>(done => setTimeout(() => done(undefined), 1500));
    versionId = await Promise.race([runningPromise, runningTimeout]);
    if (!versionId) return;
    await cdp.send('ServiceWorker.stopWorker', { versionId }).catch(() => {});
    const stoppedTimeout = new Promise<void>(done => setTimeout(done, 3000));
    await Promise.race([stoppedPromise, stoppedTimeout]);
  } finally {
    await cdp.detach().catch(() => {});
  }
}

async function wakeExtensionWorker(
  context: BrowserContext,
  parked: Page,
  extensionId: string,
  forceNavigate: boolean,
): Promise<ExtensionWorker> {
  if (!forceNavigate) {
    const existing = getLiveWorker(context);
    if (existing) return existing;
  }
  const swPromise = context
    .waitForEvent('serviceworker', {
      predicate: w => w.url().endsWith('/background.js'),
      timeout: 10000,
    })
    .catch(() => undefined);
  await parked.goto(`chrome-extension://${extensionId}/options/index.html`, { waitUntil: 'domcontentloaded' });
  const live = getLiveWorker(context) ?? ((await swPromise) as ExtensionWorker | undefined);
  if (!live) throw new Error('Failed to wake extension service worker');
  await parked.goto('about:blank');
  return live;
}

async function clearExtensionState(worker: ExtensionWorker, preserveLedgerSession = false) {
  await worker.evaluate(async preserveSession => {
    await chrome.storage.local.clear();
    if (preserveSession) {
      // The running worker already bound this browser session to its ledger nonce.
      const keys = await chrome.storage.session.getKeys();
      await chrome.storage.session.remove(keys.filter(key => key !== 'ledgerSession'));
    } else {
      await chrome.storage.session.clear();
    }
    const manifest = chrome.runtime.getManifest();
    const requiredPermissions = new Set(manifest.permissions ?? []);
    const requiredOrigins = new Set(manifest.host_permissions ?? []);
    // Firefox's permissions.getAll() normalizes path-scoped host_permissions (e.g.
    // "https://www.google.com/search*") to origin-only ("https://www.google.com/*").
    const normalizeOrigin = (pattern: string) => {
      const match = pattern.match(/^(\*|https?|file|ftp):\/\/([^/]+)(\/.*)?$/);
      return match ? `${match[1]}://${match[2]}/*` : pattern;
    };
    const requiredNormalizedOrigins = new Set([...requiredOrigins].map(item => normalizeOrigin(String(item))));
    const granted = await chrome.permissions.getAll();
    for (const p of (granted.permissions ?? []).filter(item => !requiredPermissions.has(item))) {
      try {
        await chrome.permissions.remove({ permissions: [p] });
      } catch {
        // Ignore non-removable permissions
      }
    }
    for (const o of (granted.origins ?? []).filter(
      item => !requiredOrigins.has(item) && !requiredNormalizedOrigins.has(normalizeOrigin(item)),
    )) {
      try {
        await chrome.permissions.remove({ origins: [o] });
      } catch {
        // Ignore non-removable origins
      }
    }
  }, preserveLedgerSession);
}

export const test = base.extend<
  { lab: Lab; automation: Automation; provider: string; eagerTools: string[] | undefined },
  { extensionDir: string; workerLab: WorkerLab }
>({
  extensionDir: [resolve('dist'), { scope: 'worker' }],
  automation: [{}, { option: true }],
  provider: ['sample', { option: true }],
  eagerTools: [undefined, { option: true }],
  workerLab: [
    async ({ extensionDir: dist }, use) => {
      const root = mkdtempSync(join(tmpdir(), 'dreamwalk-brave-worker-'));
      const internalPort = await allocatePort();
      writeProxyConfig(root, 'sample', false);

      let warmProxy: ChildProcess | undefined;
      let context: BrowserContext | undefined;
      let warmGateOpen = false;
      const gateSockets = new Set<Socket>();
      const gateServer = createServer(client => {
        if (!warmGateOpen) {
          client.destroy();
          return;
        }
        const upstream = tcpConnect(internalPort, '127.0.0.1');
        gateSockets.add(client);
        gateSockets.add(upstream);
        const cleanup = () => {
          gateSockets.delete(client);
          gateSockets.delete(upstream);
          if (!client.destroyed) client.destroy();
          if (!upstream.destroyed) upstream.destroy();
        };
        client.on('error', cleanup);
        upstream.on('error', cleanup);
        client.on('close', cleanup);
        upstream.on('close', cleanup);
        client.pipe(upstream);
        upstream.pipe(client);
      });
      gateServer.listen(0, '127.0.0.1');
      await once(gateServer, 'listening');
      const port = (gateServer.address() as AddressInfo).port;
      const origin = 'http://127.0.0.1:' + port;

      const activeRouting = { allowedPorts: new Set<number>([port]) };
      const visitedOrigins = new Set<string>(BASELINE_ORIGINS);
      const recordOrigin = (rawUrl: string) => {
        try {
          const parsed = new URL(rawUrl);
          if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
            visitedOrigins.add(parsed.origin);
          }
        } catch {
          // Ignore non-URL frames (about:blank, etc.)
        }
      };

      const workerState: WorkerLab = {
        context: undefined as unknown as BrowserContext,
        parked: undefined as unknown as Page,
        extensionId: '',
        workerUrl: '',
        root,
        port,
        origin,
        activeRouting,
        visitedOrigins,
        origRoute: undefined as unknown as BrowserContext['route'],
        origUnroute: undefined as unknown as BrowserContext['unroute'],
        activeLogPath: undefined,
        warmBanner: '',
        warmAlive: false,
        hasRunTest: false,
        async ensureWarmProxy() {
          if (workerState.warmAlive && warmProxy && warmProxy.exitCode === null && warmProxy.signalCode === null) {
            return;
          }
          await stopProcess(warmProxy);
          warmProxy = undefined;
          workerState.warmAlive = false;
          const started = await spawnProxyProcess({
            root,
            port: internalPort,
            transport: 'streamable-http',
            onData: chunk => {
              if (workerState.activeLogPath) appendFileSync(workerState.activeLogPath, chunk);
            },
          });
          warmProxy = started.proc;
          workerState.warmBanner = started.banner.replaceAll(`:${internalPort}`, `:${port}`);
          workerState.warmAlive = true;
        },
        async stopWarmProxy() {
          await stopProcess(warmProxy);
          warmProxy = undefined;
          workerState.warmAlive = false;
        },
        openWarmGate() {
          warmGateOpen = true;
        },
        closeWarmGate() {
          warmGateOpen = false;
          for (const socket of [...gateSockets]) {
            socket.destroy();
          }
          gateSockets.clear();
        },
      };

      try {
        await workerState.ensureWarmProxy();

        if (isFirefox) {
          const ffSession = await launchFirefoxExtensionContext({
            extensionDir: dist,
            viewport: { width: 1440, height: 950 },
            ...(process.env.DW_DEMO_DIR
              ? { recordVideo: { dir: process.env.DW_DEMO_DIR, size: { width: 1440, height: 950 } } }
              : {}),
          });
          workerState.firefoxSession = ffSession;
          workerState.context = ffSession.context;
          context = ffSession.context;
          workerState.workerUrl = ffSession.worker.url();
          workerState.extensionId = ffSession.extensionId;
          firefoxSessions.set(workerState.workerUrl, ffSession);
        } else {
          context = await chromium.launchPersistentContext('', {
            executablePath: process.env.BRAVE_PATH || '/usr/bin/brave-browser',
            headless: true,
            viewport: { width: 1440, height: 950 },
            ...(process.env.DW_DEMO_DIR
              ? { recordVideo: { dir: process.env.DW_DEMO_DIR, size: { width: 1440, height: 950 } } }
              : {}),
            args: [
              '--disable-extensions-except=' + dist,
              '--load-extension=' + dist,
              '--disable-brave-update',
              '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
            ],
          });
          workerState.context = context;
        }
        workerState.origRoute = context.route.bind(context);
        workerState.origUnroute = context.unroute.bind(context);

        context.on('page', newPage => {
          newPage.on('framenavigated', frame => recordOrigin(frame.url()));
        });

        await workerState.origRoute('**/*', route => {
          const target = new URL(route.request().url());
          if (target.href === url) return route.fulfill({ path: resolve('tests/brave/chat.html') });
          if (
            (target.hostname === '127.0.0.1' && activeRouting.allowedPorts.has(Number(target.port))) ||
            target.protocol === 'chrome-extension:' ||
            target.protocol === 'moz-extension:'
          ) {
            return route.continue();
          }
          return route.abort();
        });

        if (!isFirefox) {
          const initialWorker =
            getLiveWorker(context) ??
            ((await context.waitForEvent('serviceworker', {
              predicate: w => w.url().endsWith('/background.js'),
              timeout: 10000,
            })) as ExtensionWorker);
          workerState.workerUrl = initialWorker.url();
          workerState.extensionId = new URL(initialWorker.url()).host;
        }

        const parked = context.pages()[0] ?? (await context.newPage());
        if (parked.url() !== 'about:blank') await parked.goto('about:blank');
        workerState.parked = parked;

        await use(workerState);
      } finally {
        workerState.closeWarmGate();
        gateServer.close();
        await stopProcess(warmProxy);
        if (workerState.firefoxSession) {
          firefoxSessions.delete(workerState.workerUrl);
          await workerState.firefoxSession.close();
        } else {
          await context?.close();
        }
        rmSync(root, { recursive: true, force: true });
      }
    },
    { scope: 'worker' },
  ],
  lab: async ({ automation, provider, workerLab, eagerTools }, use, info) => {
    const { context, parked, extensionId, workerUrl, activeRouting, visitedOrigins, origRoute, origUnroute } =
      workerLab;
    const isDefaultConfig = provider === 'sample' && !automation.ambiguous && !eagerTools;
    const log = info.outputPath('proxy.log');
    const traceEnabled = process.env.CI === 'true' || process.env.CI === '1' || process.env.PW_TRACE === '1';

    let activeRoot = workerLab.root;
    let activePort = workerLab.port;
    let testOrigin = workerLab.origin;
    let dedicatedRoot: string | undefined;
    let dedicatedPort: number | undefined;
    let dedicatedProxy: ChildProcess | undefined;
    let page: Page | undefined;
    let worker: ExtensionWorker | undefined;

    const extraRoutes: RouteEntry[] = [];
    context.route = (async (routeUrl, handler, options) => {
      extraRoutes.push({ url: routeUrl, handler });
      return origRoute(routeUrl, handler, options);
    }) as BrowserContext['route'];
    context.unroute = (async (routeUrl, handler) => {
      for (let i = extraRoutes.length - 1; i >= 0; i--) {
        if (extraRoutes[i].url === routeUrl && (!handler || extraRoutes[i].handler === handler)) {
          extraRoutes.splice(i, 1);
        }
      }
      return origUnroute(routeUrl, handler);
    }) as BrowserContext['unroute'];

    try {
      // Ensure the warm gate starts closed so initial page load matches a stopped proxy.
      workerLab.closeWarmGate();
      workerLab.activeLogPath = undefined;

      // Defensive close of any stray pages except the parked blank page.
      await Promise.all(
        context
          .pages()
          .filter(p => p !== parked)
          .map(p => p.close().catch(() => {})),
      );
      if (parked.url() !== 'about:blank') await parked.goto('about:blank').catch(() => {});

      // Clear cookies and all origin storage before waking the clean worker.
      await context.clearCookies();
      if (isFirefox) {
        const ffSession = workerLab.firefoxSession!;
        worker = (workerLab.hasRunTest
          ? await ffSession.reloadBackground()
          : ffSession.worker) as unknown as ExtensionWorker;
      } else {
        const cdp = await context.newCDPSession(parked);
        try {
          await Promise.all(
            [...visitedOrigins].map(origin =>
              cdp.send('Storage.clearDataForOrigin', { origin, storageTypes: 'all' }).catch(() => {}),
            ),
          );
        } finally {
          await cdp.detach().catch(() => {});
        }

        // Always navigate options/index.html to wake the stopped worker after the first test
        // (Playwright keeps the cached Worker handle in context.serviceWorkers()).
        worker = await wakeExtensionWorker(context, parked, extensionId, workerLab.hasRunTest);
      }
      workerLab.hasRunTest = true;

      // Double-check clean storage & permissions right before seeding.
      await clearExtensionState(worker, true);

      // Configure proxy workspace for this test.
      if (isDefaultConfig) {
        await workerLab.ensureWarmProxy();
        resetWorkspaceFiles(activeRoot);
        workerLab.openWarmGate();
        await fetch(workerLab.origin + '/v1/ledger', { method: 'DELETE' }).catch(() => {});
        workerLab.closeWarmGate();
        activeRouting.allowedPorts.add(workerLab.port);
      } else {
        dedicatedRoot = mkdtempSync(join(tmpdir(), 'dreamwalk-brave-'));
        activeRoot = dedicatedRoot;
        activePort = await allocatePort();
        testOrigin = 'http://127.0.0.1:' + activePort;
        activeRouting.allowedPorts.add(activePort);
        writeProxyConfig(activeRoot, provider, Boolean(automation.ambiguous), eagerTools);
      }

      const record = join(activeRoot, 'calls.jsonl');
      const note = join(activeRoot, 'note.txt');

      if (!automation.freshDefaults) {
        await worker.evaluate(
          async ({ origin, automation, sidebarVisible }) => {
            const delays = { autoExecuteDelay: 0, autoInsertDelay: 0, autoSubmitDelay: 0 };
            await chrome.storage.local.set({
              mcpServerUrl: origin + '/mcp',
              mcpConnectionType: 'streamable-http',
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
            origin: testOrigin,
            sidebarVisible: automation.sidebarVisible ?? true,
            automation: {
              autoExecute: !!automation.autoExecute,
              autoInsert: !!automation.autoInsert,
              resultDelivery: automation.resultDelivery,
              autoSubmit: !!automation.autoSubmit,
            },
          },
        );
      }

      if (traceEnabled) {
        await context.tracing.start({ screenshots: true, snapshots: true });
      }

      page = await context.newPage();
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

        const stopProxy = async () => {
          if (dedicatedProxy) {
            await stopProcess(dedicatedProxy);
            dedicatedProxy = undefined;
            return;
          }
          if (isDefaultConfig) {
            workerLab.closeWarmGate();
            await workerLab.stopWarmProxy();
          }
        };

        const startProxy = async (transport: ProxyTransport = 'streamable-http', token?: string) => {
          if (dedicatedProxy) {
            await stopProcess(dedicatedProxy);
            dedicatedProxy = undefined;
          }
          if (isDefaultConfig && !token && transport === 'streamable-http') {
            await workerLab.ensureWarmProxy();
            activeRouting.allowedPorts.add(workerLab.port);
            if (!existsSync(log) && workerLab.warmBanner) {
              writeFileSync(log, workerLab.warmBanner);
            }
            workerLab.activeLogPath = log;
            workerLab.openWarmGate();
            return endpointFor(workerLab.origin, workerLab.port, 'streamable-http');
          }

          workerLab.closeWarmGate();
          workerLab.activeLogPath = undefined;
          let targetPort = activePort;
          let targetOrigin = testOrigin;
          if (isDefaultConfig) {
            if (dedicatedPort === undefined) {
              dedicatedPort = await allocatePort();
              activeRouting.allowedPorts.add(dedicatedPort);
            }
            targetPort = dedicatedPort;
            targetOrigin = 'http://127.0.0.1:' + dedicatedPort;
          }

          const started = await spawnProxyProcess({
            root: activeRoot,
            port: targetPort,
            transport,
            token,
            onData: chunk => appendFileSync(log, chunk),
          });
          dedicatedProxy = started.proc;
          return endpointFor(targetOrigin, targetPort, transport);
        };

        const connect = async (transport: ProxyTransport = 'streamable-http') => {
          const endpoint = await startProxy(transport);
          await settings.click();
          await page!.getByRole('textbox', { name: 'Server URI' }).fill(endpoint);
          await page!.getByRole('button', { name: 'Save & Reconnect' }).click();
          await expect(page!.getByText('Connected', { exact: true })).toBeVisible();
          await page!.getByPlaceholder('Search tools...').fill('echo');
          await expect(page!.getByRole('checkbox', { name: 'Enable echo' }).first()).toBeChecked();
        };

        await use({
          page,
          worker,
          origin: testOrigin,
          startProxy,
          stopProxy,
          connect,
          calls: () =>
            existsSync(record)
              ? readFileSync(record, 'utf8')
                  .trim()
                  .split('\n')
                  .filter(Boolean)
                  .map(line => JSON.parse(line))
              : [],
          note: () => (existsSync(note) ? readFileSync(note, 'utf8') : undefined),
          stateDbPath: () => join(activeRoot, '.dreamwalk', 'state.db'),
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
          if (traceEnabled) {
            await context.tracing.stop({ path: info.outputPath('trace.zip') });
          }
        } else if (traceEnabled) {
          await context.tracing.stop();
        }
      }
    } finally {
      workerLab.closeWarmGate();
      workerLab.activeLogPath = undefined;
      await stopProcess(dedicatedProxy);
      dedicatedProxy = undefined;
      if (dedicatedPort !== undefined) {
        activeRouting.allowedPorts.delete(dedicatedPort);
      }
      if (!isDefaultConfig) {
        activeRouting.allowedPorts.delete(activePort);
      }

      // Restore base routing by unrouting every test-added context route in LIFO order.
      for (let i = extraRoutes.length - 1; i >= 0; i--) {
        await origUnroute(extraRoutes[i].url, extraRoutes[i].handler).catch(() => {});
      }
      context.route = origRoute;
      context.unroute = origUnroute;

      // Reset per-origin zoom before closing pages so tests calling chrome.tabs.setZoom never leak zoom.
      if (worker) {
        await Promise.race([
          worker.evaluate(async () => {
            const tabs = await chrome.tabs.query({});
            await Promise.all(tabs.map(t => (t.id ? chrome.tabs.setZoom(t.id, 1).catch(() => {}) : undefined)));
          }),
          new Promise<void>(resolve => setTimeout(resolve, 1000)),
        ]).catch(() => {});
      }

      // Close all pages opened during this test; keep parked blank page alive.
      await Promise.all(
        context
          .pages()
          .filter(p => p !== parked)
          .map(async p => {
            if (isFirefox) {
              const pUrl = p.url();
              if (pUrl.startsWith('http://') || pUrl.startsWith('https://')) {
                await p
                  .evaluate(async () => {
                    try {
                      localStorage.clear();
                      sessionStorage.clear();
                      if (typeof indexedDB?.databases === 'function') {
                        const dbs = await indexedDB.databases();
                        await Promise.all(dbs.map(db => (db.name ? indexedDB.deleteDatabase(db.name) : undefined)));
                      }
                    } catch {
                      // Best-effort cleanup
                    }
                  })
                  .catch(() => {});
              }
            }
            await p.close().catch(() => {});
          }),
      );
      if (parked.url() !== 'about:blank') await parked.goto('about:blank').catch(() => {});

      const record = join(activeRoot, 'calls.jsonl');
      if (existsSync(record)) writeFileSync(info.outputPath('calls.jsonl'), readFileSync(record));
      if (dedicatedRoot) rmSync(dedicatedRoot, { recursive: true, force: true });

      // CRITICAL: Clear storage/permissions BEFORE stopping the SW so the next test's
      // fresh background.js boots with 100% empty local/session storage at module load.
      try {
        if (!worker) {
          worker = isFirefox
            ? (workerLab.firefoxSession!.worker as unknown as ExtensionWorker)
            : await wakeExtensionWorker(context, parked, extensionId, true);
        }
        await Promise.race([
          clearExtensionState(worker),
          new Promise((_, reject) => setTimeout(() => reject(new Error('SW_CLEAR_TIMEOUT')), 2000)),
        ]).catch(async () => {
          const woken = isFirefox
            ? ((await workerLab.firefoxSession!.reloadBackground()) as unknown as ExtensionWorker)
            : await wakeExtensionWorker(context, parked, extensionId, true);
          await clearExtensionState(woken);
        });
      } catch {
        // Best-effort cleanup if worker context is closing.
      }
      if (!isFirefox) {
        await stopExtensionWorker(parked, workerUrl);
      }
    }
  },
});

export function call(name: string, id: number, message: string) {
  return [
    `// @dw:run BRVTST #${id}`,
    `return await mcp.sample.${name}({ message: ${JSON.stringify(message)} });`,
    `// @dw:end BRVTST #${id}`,
  ].join('\n');
}

export async function turn(page: Page, text: string | string[]) {
  const blocks = Array.isArray(text) ? text : [text];
  await page.locator('main').evaluate((main, blocks) => {
    const assistant = document.createElement('div');
    assistant.dataset.messageAuthorRole = 'assistant';
    for (const block of blocks) {
      const pre = document.createElement('pre');
      pre.textContent = block;
      assistant.append(pre);
    }
    main.append(assistant);
  }, blocks);
  return page.locator('main > div').last().locator('.function-block:visible');
}

export async function turnAndRun(page: Page, text: string) {
  const cards = await turn(page, text);
  const card = cards.first();
  const button = card.getByRole('button', { name: 'Run', exact: true });
  await button.waitFor({ state: 'visible' });
  await button.click({ trial: true }).catch(() => {});
  const alreadyStarted = await card
    .evaluate(
      el =>
        el.classList.contains('exec-running') ||
        el.classList.contains('exec-success') ||
        el.classList.contains('exec-error'),
    )
    .catch(() => false);
  if (!alreadyStarted) {
    await button.click();
  }
  return cards;
}

export async function restartWorker(extension: Page, worker: Lab['worker']) {
  if (isFirefox) {
    const session = firefoxSessions.get(worker.url());
    if (!session) throw new Error(`No Firefox RDP session registered for ${worker.url()}`);
    await session.reloadBackground();
    return;
  }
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
