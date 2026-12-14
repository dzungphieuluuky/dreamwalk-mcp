const GATEWAY_WS_URL = 'ws://127.0.0.1:3006/ws';
const KEEPALIVE_ALARM = 'dw-ws-keepalive';

let ws: WebSocket | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
const pendingQueue: string[] = [];

function ensureSocket(): void {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }
  ws = new WebSocket(GATEWAY_WS_URL);

  ws.onopen = () => {
    while (pendingQueue.length > 0 && ws?.readyState === WebSocket.OPEN) {
      const msg = pendingQueue.shift();
      if (msg) ws.send(msg);
    }
  };

  ws.onmessage = (event) => {
    const payload = typeof event.data === 'string' ? JSON.parse(event.data) : event.data;
    chrome.tabs.query({}, (tabs) => {
      for (const tab of tabs) {
        if (tab.id !== undefined) {
          chrome.tabs.sendMessage(tab.id, { kind: 'dw_server_msg', payload }).catch(() => {});
        }
      }
    });
  };

  ws.onclose = () => {
    ws = null;
    if (!reconnectTimer) {
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        ensureSocket();
      }, 1500);
    }
  };
}

chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.4 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === KEEPALIVE_ALARM) {
    ensureSocket();
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.kind === 'dw_client_msg') {
    const raw = JSON.stringify(msg.payload);
    ensureSocket();
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(raw);
    } else {
      pendingQueue.push(raw);
    }
    sendResponse({ ok: true });
  }
  return false;
});

ensureSocket();
