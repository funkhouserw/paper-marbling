// Zero-dependency RFC 6455 WebSocket upgrade handler for Node's local server (mcp/dev parity).
import { createHash } from 'node:crypto';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuf]);
}

export function upgradeWebSocket(req, socket, head, { maxFrameBytes = 1536 * 1024 } = {}) {
  const key = req.headers['sec-websocket-key'];
  if (!key || req.headers.upgrade?.toLowerCase() !== 'websocket') {
    socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
    socket.destroy();
    return null;
  }
  const accept = createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
  socket.write([
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`,
    '',
    '',
  ].join('\r\n'));

  let closed = false;
  let buf = head?.length ? Buffer.from(head) : Buffer.alloc(0);
  const messageHandlers = new Set();
  const closeHandlers = new Set();

  const emitClose = () => {
    if (closed) return;
    closed = true;
    for (const fn of closeHandlers) fn();
  };

  const ws = {
    send(text) {
      if (closed || socket.destroyed) return;
      socket.write(encodeFrame(0x1, Buffer.from(String(text), 'utf8')));
    },
    close(code = 1000, reason = '') {
      if (closed) return;
      closed = true;
      if (!socket.destroyed) {
        const r = Buffer.from(String(reason).slice(0, 60), 'utf8');
        const payload = Buffer.alloc(2 + r.length);
        payload.writeUInt16BE(code, 0);
        r.copy(payload, 2);
        try { socket.write(encodeFrame(0x8, payload)); } catch {}
        socket.end();
      }
      for (const fn of closeHandlers) fn();
    },
    onMessage(fn) { messageHandlers.add(fn); },
    onClose(fn) { closeHandlers.add(fn); },
  };

  let fragments = [];
  let fragmentBytes = 0;

  const pump = () => {
    while (buf.length >= 2) {
      const b0 = buf[0];
      const b1 = buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;

      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        const big = buf.readBigUInt64BE(2);
        if (big > BigInt(maxFrameBytes)) { ws.close(1009, 'too big'); return; }
        len = Number(big);
        off = 10;
      }

      if (len > maxFrameBytes || fragmentBytes + len > maxFrameBytes) {
        ws.close(1009, 'too big');
        return;
      }
      const maskLen = masked ? 4 : 0;
      if (buf.length < off + maskLen + len) return;

      const payload = Buffer.allocUnsafe(len);
      if (masked) {
        const mask = buf.subarray(off, off + 4);
        const raw = buf.subarray(off + 4, off + 4 + len);
        for (let i = 0; i < len; i++) payload[i] = raw[i] ^ mask[i & 3];
      } else {
        buf.copy(payload, 0, off, off + len);
      }
      buf = buf.subarray(off + maskLen + len);

      if (opcode === 0x8) {
        ws.close(1000, 'client closed');
        return;
      }
      if (opcode === 0x9) {
        if (!closed && !socket.destroyed) socket.write(encodeFrame(0xA, payload));
        continue;
      }
      if (opcode === 0xA) continue;
      if (opcode === 0x1 || opcode === 0x2 || opcode === 0x0) {
        fragments.push(payload);
        fragmentBytes += payload.length;
        if (fin) {
          const text = Buffer.concat(fragments).toString('utf8');
          fragments = [];
          fragmentBytes = 0;
          if (text === 'ping') {
            ws.send('pong');
          } else {
            for (const fn of messageHandlers) fn(text);
          }
        }
      }
    }
  };

  socket.on('data', (chunk) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    pump();
  });
  socket.on('close', emitClose);
  socket.on('error', emitClose);
  if (buf.length) pump();
  return ws;
}
