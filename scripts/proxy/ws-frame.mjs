import { createHash } from 'node:crypto';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const DEFAULT_MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;

const OPCODE_CONTINUATION = 0x0;
const OPCODE_TEXT = 0x1;
const OPCODE_BINARY = 0x2;
const OPCODE_CLOSE = 0x8;
const OPCODE_PING = 0x9;
const OPCODE_PONG = 0xa;

export function acceptKey(secWebSocketKey) {
  return createHash('sha1')
    .update(String(secWebSocketKey) + WS_GUID)
    .digest('base64');
}

export function encodeFrame(opcode, payload = Buffer.alloc(0)) {
  const data = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const firstByte = 0x80 | (opcode & 0x0f);
  const length = data.length;

  let header;
  if (length <= 125) {
    header = Buffer.from([firstByte, length]);
  } else if (length <= 0xffff) {
    header = Buffer.allocUnsafe(4);
    header[0] = firstByte;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = firstByte;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }

  return length === 0 ? header : Buffer.concat([header, data]);
}

export function createFrameDecoder({
  maxPayloadBytes = DEFAULT_MAX_PAYLOAD_BYTES,
  onMessage,
  onPing,
  onClose,
  onError,
} = {}) {
  let buffer = Buffer.alloc(0);
  let fragments = [];
  let fragmentBytes = 0;
  let fragmentOpcode = 0;
  let failed = false;

  const fail = message => {
    failed = true;
    buffer = Buffer.alloc(0);
    fragments = [];
    fragmentBytes = 0;
    fragmentOpcode = 0;
    onError?.(new Error(message));
  };

  return function decode(chunk) {
    if (failed || !chunk || chunk.length === 0) return;
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    buffer = buffer.length === 0 ? incoming : Buffer.concat([buffer, incoming]);

    while (!failed && buffer.length >= 2) {
      const byte0 = buffer[0];
      const byte1 = buffer[1];
      const fin = (byte0 & 0x80) !== 0;
      const opcode = byte0 & 0x0f;
      const masked = (byte1 & 0x80) !== 0;
      const indicator = byte1 & 0x7f;

      let offset = 2;
      let payloadLength = indicator;

      if (indicator === 126) {
        if (buffer.length < offset + 2) return;
        payloadLength = buffer.readUInt16BE(offset);
        offset += 2;
      } else if (indicator === 127) {
        if (buffer.length < offset + 8) return;
        const length64 = buffer.readBigUInt64BE(offset);
        if (length64 > BigInt(maxPayloadBytes)) {
          fail(`WebSocket frame exceeds ${maxPayloadBytes} byte limit`);
          return;
        }
        payloadLength = Number(length64);
        offset += 8;
      }

      if (payloadLength > maxPayloadBytes) {
        fail(`WebSocket frame exceeds ${maxPayloadBytes} byte limit`);
        return;
      }

      if (opcode === OPCODE_CONTINUATION && fragmentBytes + payloadLength > maxPayloadBytes) {
        fail(`WebSocket fragmented message exceeds ${maxPayloadBytes} byte limit`);
        return;
      }

      let maskKey = null;
      if (masked) {
        if (buffer.length < offset + 4) return;
        maskKey = buffer.subarray(offset, offset + 4);
        offset += 4;
      }

      if (buffer.length < offset + payloadLength) return;

      const rawPayload = buffer.subarray(offset, offset + payloadLength);
      let payload;
      if (masked && maskKey) {
        payload = Buffer.allocUnsafe(payloadLength);
        for (let i = 0; i < payloadLength; i += 1) {
          payload[i] = rawPayload[i] ^ maskKey[i & 3];
        }
      } else {
        payload = Buffer.from(rawPayload);
      }

      buffer = buffer.subarray(offset + payloadLength);

      if (opcode === OPCODE_CLOSE) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
        onClose?.(code);
        continue;
      }

      if (opcode === OPCODE_PING) {
        onPing?.(payload);
        continue;
      }

      if (opcode === OPCODE_PONG) {
        continue;
      }

      if (opcode === OPCODE_CONTINUATION) {
        if (fragmentOpcode === 0) {
          fail('Unexpected WebSocket continuation frame');
          return;
        }
        fragments.push(payload);
        fragmentBytes += payload.length;
        if (fin) {
          const combined = Buffer.concat(fragments, fragmentBytes);
          const completedOpcode = fragmentOpcode;
          fragments = [];
          fragmentBytes = 0;
          fragmentOpcode = 0;
          if (completedOpcode === OPCODE_TEXT) {
            onMessage?.(combined.toString('utf8'));
          }
        }
        continue;
      }

      if (opcode === OPCODE_TEXT || opcode === OPCODE_BINARY) {
        if (fin) {
          if (fragmentOpcode !== 0) {
            fail('Unexpected data frame during fragmented WebSocket message');
            return;
          }
          if (opcode === OPCODE_TEXT) {
            onMessage?.(payload.toString('utf8'));
          }
        } else {
          if (fragmentOpcode !== 0) {
            fail('Overlapping fragmented WebSocket message');
            return;
          }
          fragmentOpcode = opcode;
          fragments = [payload];
          fragmentBytes = payload.length;
        }
      }
    }
  };
}
