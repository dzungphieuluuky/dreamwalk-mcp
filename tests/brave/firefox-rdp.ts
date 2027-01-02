import { firefox, type BrowserContext, type FirefoxBrowser } from '@playwright/test';
import { once } from 'node:events';
import { connect, createServer, type Socket } from 'node:net';

type RdpPacket = Record<string, any>;

export type FirefoxExtensionWorker = {
  url(): string;
  evaluate<R>(fn: string | (() => R | Promise<R>)): Promise<R>;
  evaluate<R, Arg>(fn: (arg: Arg) => R | Promise<R>, arg: Arg): Promise<R>;
};

export type FirefoxExtensionSession = {
  context: BrowserContext;
  worker: FirefoxExtensionWorker;
  extensionOrigin: string;
  extensionId: string;
  addonId: string;
  reloadBackground(): Promise<FirefoxExtensionWorker>;
  close(): Promise<void>;
};

const DEFAULT_GECKO_ID = 'dreamwalk@dzungphieuluuky.dev';

async function allocatePort(): Promise<number> {
  const server = createServer(socket => socket.destroy());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  await new Promise<void>(done => server.close(() => done()));
  return port;
}

class FirefoxRdpClient {
  private socket: Socket | undefined;
  private buffer = Buffer.alloc(0);
  private readonly queues = new Map<
    string,
    Array<{ resolve: (pkt: RdpPacket) => void; reject: (err: Error) => void }>
  >();
  private readonly listeners = new Set<(pkt: RdpPacket) => boolean>();
  private closed = false;

  constructor(private readonly port: number) {}

  async connect(timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const sock = connect(this.port, '127.0.0.1');
        await once(sock, 'connect');
        this.socket = sock;
        break;
      } catch {
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }
    if (!this.socket) {
      throw new Error(`Failed to connect to Firefox RDP server on 127.0.0.1:${this.port}`);
    }

    const greeting = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for Firefox RDP greeting')), 5_000);
      this.listeners.add(() => {
        clearTimeout(timer);
        resolve();
        return true;
      });
    });

    this.socket.on('data', chunk => {
      this.buffer = Buffer.concat([this.buffer, typeof chunk === 'string' ? Buffer.from(chunk) : chunk]);
      this.drain();
    });
    this.socket.on('error', err => this.failAll(err));
    this.socket.on('close', () => {
      this.closed = true;
      this.failAll(new Error('Firefox RDP connection closed'));
    });

    await greeting;
  }

  private failAll(err: Error): void {
    for (const queue of this.queues.values()) {
      while (queue.length > 0) queue.shift()!.reject(err);
    }
    this.queues.clear();
  }

  private drain(): void {
    while (true) {
      const colon = this.buffer.indexOf(0x3a); // ':'
      if (colon === -1) return;
      const len = Number(this.buffer.subarray(0, colon).toString('ascii'));
      if (!Number.isFinite(len) || len < 0) return;
      if (this.buffer.length < colon + 1 + len) return;
      const raw = this.buffer.subarray(colon + 1, colon + 1 + len).toString('utf8');
      this.buffer = this.buffer.subarray(colon + 1 + len);
      let pkt: RdpPacket;
      try {
        pkt = JSON.parse(raw);
      } catch {
        continue;
      }

      for (const listener of [...this.listeners]) {
        try {
          if (listener(pkt)) this.listeners.delete(listener);
        } catch {
          this.listeners.delete(listener);
        }
      }

      // Skip unsolicited events when matching request/response FIFO per actor.
      if (
        pkt.type === 'evaluationResult' ||
        pkt.type === 'target-available-form' ||
        pkt.type === 'target-destroyed-form'
      ) {
        continue;
      }
      if (typeof pkt.from === 'string') {
        const queue = this.queues.get(pkt.from);
        if (queue && queue.length > 0) {
          queue.shift()!.resolve(pkt);
        }
      }
    }
  }

  send(pkt: RdpPacket, timeoutMs = 15_000): Promise<RdpPacket> {
    if (this.closed || !this.socket) {
      return Promise.reject(new Error('Firefox RDP connection is not open'));
    }
    const to = String(pkt.to);
    const body = Buffer.from(JSON.stringify(pkt), 'utf8');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const queue = this.queues.get(to);
        if (queue) {
          const idx = queue.indexOf(entry);
          if (idx !== -1) queue.splice(idx, 1);
        }
        reject(new Error(`Firefox RDP request timed out: ${pkt.type} -> ${to}`));
      }, timeoutMs);

      const entry = {
        resolve: (res: RdpPacket) => {
          clearTimeout(timer);
          resolve(res);
        },
        reject: (err: Error) => {
          clearTimeout(timer);
          reject(err);
        },
      };
      if (!this.queues.has(to)) this.queues.set(to, []);
      this.queues.get(to)!.push(entry);
      this.socket!.write(Buffer.concat([Buffer.from(`${body.length}:`), body]));
    });
  }

  sendFireAndForget(pkt: RdpPacket): void {
    if (this.closed || !this.socket) return;
    const body = Buffer.from(JSON.stringify(pkt), 'utf8');
    this.socket.write(Buffer.concat([Buffer.from(`${body.length}:`), body]));
  }

  waitForEvent(predicate: (pkt: RdpPacket) => boolean, timeoutMs = 10_000): Promise<RdpPacket> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.listeners.delete(listener);
        reject(new Error('Timed out waiting for Firefox RDP event'));
      }, timeoutMs);
      const listener = (pkt: RdpPacket) => {
        if (predicate(pkt)) {
          clearTimeout(timer);
          resolve(pkt);
          return true;
        }
        return false;
      };
      this.listeners.add(listener);
    });
  }

  async readGripValue(value: unknown): Promise<unknown> {
    if (!value || typeof value !== 'object') return value;
    const obj = value as RdpPacket;
    if (obj.type === 'undefined') return undefined;
    if (obj.type === 'null') return null;
    if (obj.type === 'longString' && typeof obj.actor === 'string' && typeof obj.length === 'number') {
      const initial = typeof obj.initial === 'string' ? obj.initial : '';
      let full = initial;
      const chunkSize = 65_536;
      for (let start = initial.length; start < obj.length; start += chunkSize) {
        const end = Math.min(start + chunkSize, obj.length);
        const sub = await this.send({ to: obj.actor, type: 'substring', start, end });
        full += typeof sub.substring === 'string' ? sub.substring : '';
      }
      return full;
    }
    return value;
  }

  close(): void {
    this.closed = true;
    this.socket?.destroy();
    this.socket = undefined;
  }
}

export async function launchFirefoxExtensionContext(options: {
  extensionDir: string;
  userDataDir?: string;
  viewport?: { width: number; height: number } | null;
  recordVideo?: { dir: string; size?: { width: number; height: number } };
  geckoId?: string;
}): Promise<FirefoxExtensionSession> {
  const rdpPort = await allocatePort();
  const geckoId = options.geckoId ?? DEFAULT_GECKO_ID;

  const context = await firefox.launchPersistentContext(options.userDataDir ?? '', {
    headless: true,
    ...(options.viewport !== undefined ? { viewport: options.viewport } : {}),
    ...(options.recordVideo ? { recordVideo: options.recordVideo } : {}),
    args: [`-start-debugger-server=${rdpPort}`],
    firefoxUserPrefs: {
      'devtools.debugger.remote-enabled': true,
      'devtools.debugger.prompt-connection': false,
      'devtools.chrome.enabled': true,
      'xpinstall.signatures.required': false,
      // Mirror Brave's `--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1`:
      // block localhost (e.g. a developer's real :3006 proxy) and external hosts while allowing 127.0.0.1 test fixtures.
      'network.proxy.type': 1,
      'network.proxy.http': '127.0.0.1',
      'network.proxy.http_port': 1,
      'network.proxy.ssl': '127.0.0.1',
      'network.proxy.ssl_port': 1,
      'network.proxy.no_proxies_on': '127.0.0.1',
      'network.proxy.allow_hijacking_localhost': true,
    },
  });

  const rdp = new FirefoxRdpClient(rdpPort);
  let closed = false;
  let consoleActor = '';
  let evalChain: Promise<unknown> = Promise.resolve();
  let addonActor = '';
  let watcherActor = '';
  let extensionOrigin = '';
  let extensionId = '';
  let workerUrl = '';

  const attachBackgroundTarget = async (excludeActor?: string): Promise<string> => {
    const addonsRes = await rdp.send({ to: 'root', type: 'listAddons' });
    const addon = (addonsRes.addons as RdpPacket[] | undefined)?.find(a => a.id === geckoId);
    if (!addon) {
      throw new Error(`Firefox extension ${geckoId} not found after installation`);
    }
    addonActor = String(addon.actor);
    const parsedManifest = new URL(String(addon.manifestURL));
    // WHATWG URL.origin is "null" for non-special moz-extension: URLs.
    extensionId = parsedManifest.host;
    extensionOrigin = `${parsedManifest.protocol}//${parsedManifest.host}`;
    workerUrl = `${extensionOrigin}/background.js`;

    const watcherRes = await rdp.send({
      to: addonActor,
      type: 'getWatcher',
      isServerTargetSwitchingEnabled: true,
      isPopupDebuggingEnabled: true,
    });
    watcherActor = String(watcherRes.actor);

    const targetPromise = rdp.waitForEvent(
      pkt =>
        pkt.type === 'target-available-form' &&
        typeof pkt.target?.url === 'string' &&
        pkt.target.url.includes('_generated_background_page.html') &&
        pkt.target.consoleActor !== excludeActor,
      10_000,
    );
    await rdp.send({ to: watcherActor, type: 'watchTargets', targetType: 'frame' });
    const targetPkt = await targetPromise;
    return String(targetPkt.target.consoleActor);
  };

  const evaluateRaw = async <R>(text: string, timeoutMs = 20_000): Promise<R> => {
    const run = async (): Promise<R> => {
      if (closed) throw new Error('Firefox extension session is closed');
      const actor = consoleActor;
      const resultPromise = rdp.waitForEvent(pkt => pkt.type === 'evaluationResult' && pkt.from === actor, timeoutMs);
      rdp.sendFireAndForget({
        to: actor,
        type: 'evaluateJSAsync',
        text,
        mapped: { await: true },
      });
      const res = await resultPromise;
      if (res.exceptionMessage) {
        throw new Error(String(res.exceptionMessage));
      }
      if (res.exception) {
        throw new Error(String(res.exception?.preview?.message ?? res.exception));
      }
      const raw = await rdp.readGripValue(res.result);
      if (typeof raw !== 'string') {
        throw new Error(`Unexpected Firefox RDP evaluation payload: ${typeof raw}`);
      }
      const envelope = JSON.parse(raw) as { ok: boolean; value?: R; isUndef?: boolean; error?: string };
      if (!envelope.ok) {
        throw new Error(envelope.error ?? 'Evaluation failed in Firefox background page');
      }
      return (envelope.isUndef ? undefined : envelope.value) as R;
    };

    const next = evalChain.then(run, run);
    evalChain = next.catch(() => undefined);
    return next;
  };

  const worker: FirefoxExtensionWorker = {
    url: () => workerUrl,
    evaluate: ((fn: string | ((arg: unknown) => unknown), arg?: unknown) => {
      const js =
        typeof fn === 'string'
          ? `(async () => { const __res = await (async () => { return (${fn}); })(); return JSON.stringify({ ok: true, value: __res === undefined ? null : __res, isUndef: __res === undefined }); })().catch(e => JSON.stringify({ ok: false, error: e && e.stack ? e.stack : String(e) }))`
          : `(async () => { const __arg = ${arg === undefined ? 'undefined' : JSON.stringify(arg)}; const __res = await (${fn.toString()})(__arg); return JSON.stringify({ ok: true, value: __res === undefined ? null : __res, isUndef: __res === undefined }); })().catch(e => JSON.stringify({ ok: false, error: e && e.stack ? e.stack : String(e) }))`;
      return evaluateRaw(js);
    }) as FirefoxExtensionWorker['evaluate'],
  };

  const reloadBackground = async (): Promise<FirefoxExtensionWorker> => {
    const previousActor = consoleActor;
    const targetPromise = rdp.waitForEvent(
      pkt =>
        pkt.type === 'target-available-form' &&
        typeof pkt.target?.url === 'string' &&
        pkt.target.url.includes('_generated_background_page.html') &&
        pkt.target.consoleActor !== previousActor,
      10_000,
    );

    // Firefox's official addon.reload tears down the background page and emits a fresh target.
    await rdp.send({ to: addonActor, type: 'reload' });
    const newTarget = await targetPromise;
    consoleActor = String(newTarget.target.consoleActor);

    // Wait for background script to initialize its listeners/APIs.
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      try {
        await worker.evaluate(() => Boolean(globalThis.chrome?.runtime?.id));
        return worker;
      } catch {
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }
    return worker;
  };

  try {
    await rdp.connect();
    const rootInfo = await rdp.send({ to: 'root', type: 'getRoot' });
    const installRes = await rdp.send({
      to: String(rootInfo.addonsActor),
      type: 'installTemporaryAddon',
      addonPath: options.extensionDir,
      openDevTools: false,
    });
    if (installRes.error) {
      throw new Error(`installTemporaryAddon failed: ${installRes.message ?? installRes.error}`);
    }
    consoleActor = await attachBackgroundTarget();
    // Ensure background.js has initialized.
    await worker.evaluate(() => Boolean(globalThis.chrome?.runtime?.id));
  } catch (err) {
    rdp.close();
    await context.close().catch(() => undefined);
    throw err;
  }

  return {
    context,
    worker,
    extensionOrigin,
    extensionId,
    addonId: geckoId,
    reloadBackground,
    async close() {
      if (closed) return;
      closed = true;
      rdp.close();
      await context.close().catch(() => undefined);
    },
  };
}

export type _EnsureFirefoxType = FirefoxBrowser;
