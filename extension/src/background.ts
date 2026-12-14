import { ServerMsg } from './types.js';

const NATIVE_HOST_NAME = 'com.dreamwalk.gateway';
const GATEWAY_WS_URL = 'ws://127.0.0.1:3006/ws';
const GATEWAY_HEALTH_URL = 'http://127.0.0.1:3006/health';
const KEEPALIVE_ALARM = 'dw-ws-keepalive';

let nativePort: chrome.runtime.Port | null = null;
let nativeFailed = false;
let ws: WebSocket | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectDelayMs = 1500;
const pendingQueue: string[] = [];

const runToTab = new Map<string, number>();
const handleToTab = new Map<string, number>();
let lastCatalogTabId: number | null = null;

function syncKeepaliveAlarm(): void {
  if (!nativePort && runToTab.size > 0) {
    chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.4 });
  } else {
    chrome.alarms.clear(KEEPALIVE_ALARM).catch(() => {});
  }
}

function sendToTab(tabId: number | null | undefined, payload: ServerMsg): void {
  if (tabId === null || tabId === undefined) return;
  chrome.tabs.sendMessage(tabId, { kind: 'dw_server_msg', payload }).catch(() => {});
}

function handleServerMsg(payload: ServerMsg): void {
  switch (payload.type) {
    case 'catalog':
      sendToTab(lastCatalogTabId, payload);
      break;
    case 'step_state':
      sendToTab(runToTab.get(payload.run_id), payload);
      break;
    case 'run_complete':
      sendToTab(runToTab.get(payload.run_id), payload);
      runToTab.delete(payload.run_id);
      syncKeepaliveAlarm();
      break;
    case 'error':
      if (payload.run_id) {
        sendToTab(runToTab.get(payload.run_id), payload);
        runToTab.delete(payload.run_id);
        syncKeepaliveAlarm();
      }
      break;
    case 'handle_content':
      sendToTab(handleToTab.get(payload.handle), payload);
      handleToTab.delete(payload.handle);
      break;
  }
}

function ensureNative(): boolean {
  if (nativeFailed || !chrome.runtime.connectNative) return false;
  if (nativePort) return true;
  try {
    const port = chrome.runtime.connectNative(NATIVE_HOST_NAME);
    port.onMessage.addListener((msg) => handleServerMsg(msg as ServerMsg));
    port.onDisconnect.addListener(() => {
      nativePort = null;
      if (chrome.runtime.lastError) {
        nativeFailed = true;
        ensureSocket();
      }
    });
    nativePort = port;
    while (pendingQueue.length > 0) {
      const raw = pendingQueue.shift();
      if (raw) port.postMessage(JSON.parse(raw));
    }
    return true;
  } catch {
    nativeFailed = true;
    return false;
  }
}

function ensureSocket(): void {
  if (ensureNative()) return;
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }
  ws = new WebSocket(GATEWAY_WS_URL);

  ws.onopen = () => {
    reconnectDelayMs = 1500;
    while (pendingQueue.length > 0 && ws?.readyState === WebSocket.OPEN) {
      const msg = pendingQueue.shift();
      if (msg) ws.send(msg);
    }
  };

  ws.onmessage = (event) => {
    const payload = (
      typeof event.data === 'string' ? JSON.parse(event.data) : event.data
    ) as ServerMsg;
    handleServerMsg(payload);
  };

  ws.onclose = () => {
    ws = null;
    if (!reconnectTimer) {
      const delay = reconnectDelayMs;
      reconnectDelayMs = Math.min(reconnectDelayMs * 2, 15000);
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        ensureSocket();
      }, delay);
    }
  };
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === KEEPALIVE_ALARM) {
    if (runToTab.size === 0 || nativePort) {
      syncKeepaliveAlarm();
      return;
    }
    ensureSocket();
    fetch(GATEWAY_HEALTH_URL).catch(() => {});
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (lastCatalogTabId === tabId) lastCatalogTabId = null;
  let removedRun = false;
  for (const [runId, tid] of runToTab) {
    if (tid === tabId) {
      runToTab.delete(runId);
      removedRun = true;
    }
  }
  if (removedRun) syncKeepaliveAlarm();
  for (const [handle, tid] of handleToTab) {
    if (tid === tabId) handleToTab.delete(handle);
  }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.kind === 'dw_client_msg') {
    const payload = msg.payload as Record<string, unknown>;
    const tabId = sender.tab?.id;

    if (tabId !== undefined) {
      if (payload.type === 'run_block' && typeof payload.run_id === 'string') {
        runToTab.set(payload.run_id, tabId);
        syncKeepaliveAlarm();
      } else if (payload.type === 'get_catalog') {
        lastCatalogTabId = tabId;
      } else if (payload.type === 'inspect_handle' && typeof payload.handle === 'string') {
        handleToTab.set(payload.handle, tabId);
      }
    }

    ensureSocket();
    if (nativePort) {
      nativePort.postMessage(payload);
    } else if (ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    } else {
      pendingQueue.push(JSON.stringify(payload));
    }
    sendResponse({ ok: true });
  }
  return false;
});

ensureSocket();
