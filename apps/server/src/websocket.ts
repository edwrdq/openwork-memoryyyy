import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { Socket } from "node:net";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const DEFAULT_MAX_PAYLOAD = 4 * 1024 * 1024;

export interface WebSocketConnection {
  sendBinary(data: Buffer): void;
  sendText(text: string): void;
  close(code?: number, reason?: string): void;
  onMessage(callback: (data: Buffer, binary: boolean) => void): void;
  onClose(callback: () => void): void;
  destroy(): void;
}

export function rejectWebSocketUpgrade(socket: Duplex, status: number, message: string, extraHeaders = ""): void {
  if (socket.destroyed) return;
  const body = JSON.stringify({ code: status === 403 ? "origin_rejected" : "upgrade_rejected", message });
  socket.end(
    `HTTP/1.1 ${status} ${status === 403 ? "Forbidden" : "Bad Request"}\r\n` +
    "Connection: close\r\nContent-Type: application/json\r\n" +
    `Content-Length: ${Buffer.byteLength(body)}\r\n${extraHeaders}\r\n${body}`,
  );
}

function frame(opcode: number, payload: Buffer): Buffer {
  const length = payload.length;
  let header: Buffer;
  if (length < 126) {
    header = Buffer.from([0x80 | opcode, length]);
  } else if (length < 65_536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([header, payload]);
}

function closePayload(code: number, reason: string): Buffer {
  const text = Buffer.from(reason, "utf8").subarray(0, 123);
  const payload = Buffer.alloc(2 + text.length);
  payload.writeUInt16BE(code, 0);
  text.copy(payload, 2);
  return payload;
}

/**
 * Minimal RFC 6455 server endpoint for binary streams (the VNC proxy and its tests).
 * Extensions and subprotocols are deliberately not negotiated; callers must authorize
 * the HTTP upgrade (sign-in, password session, ticket and Origin) before calling this.
 */
export function acceptWebSocket(
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  options: { maxPayload?: number } = {},
): WebSocketConnection | null {
  const upgrade = (request.headers.upgrade ?? "").toLowerCase();
  const key = request.headers["sec-websocket-key"];
  const version = request.headers["sec-websocket-version"];
  if (upgrade !== "websocket" || typeof key !== "string" || !/^[A-Za-z0-9+/]{22}==$/.test(key.trim()) || version !== "13") {
    rejectWebSocketUpgrade(socket, 400, "Expected a WebSocket upgrade.");
    return null;
  }
  const accept = createHash("sha1").update(`${key.trim()}${GUID}`).digest("base64");
  (socket as Socket).setNoDelay?.(true);
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
    "Upgrade: websocket\r\nConnection: Upgrade\r\n" +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );

  const maxPayload = options.maxPayload ?? DEFAULT_MAX_PAYLOAD;
  let buffer: Buffer = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
  let messageHandler: ((data: Buffer, binary: boolean) => void) | null = null;
  let closeHandler: (() => void) | null = null;
  const pendingMessages: Array<[Buffer, boolean]> = [];
  let closed = false;
  let fragments: Buffer[] = [];
  let fragmentOpcode: number | null = null;
  let fragmentSize = 0;

  const finish = () => {
    if (closed) return;
    closed = true;
    socket.removeListener("data", onData);
    socket.removeListener("close", onSocketClose);
    socket.removeListener("end", onSocketClose);
    socket.removeListener("error", onSocketError);
    closeHandler?.();
  };

  const connection: WebSocketConnection = {
    sendBinary(data) {
      if (!closed && !socket.destroyed && socket.writable) socket.write(frame(0x2, data));
    },
    sendText(text) {
      if (!closed && !socket.destroyed && socket.writable) socket.write(frame(0x1, Buffer.from(text, "utf8")));
    },
    close(code = 1000, reason = "") {
      if (closed || socket.destroyed) return;
      if (socket.writable) socket.end(frame(0x8, closePayload(code, reason)));
      finish();
    },
    onMessage(callback) {
      messageHandler = callback;
      while (pendingMessages.length > 0 && !closed) {
        const [data, binary] = pendingMessages.shift()!;
        callback(data, binary);
      }
    },
    onClose(callback) { closeHandler = callback; if (closed) callback(); },
    destroy() {
      if (socket.destroyed) { finish(); return; }
      socket.destroy();
      finish();
    },
  };

  const protocolError = (code: number, reason: string) => {
    if (!closed && socket.writable) socket.end(frame(0x8, closePayload(code, reason)));
    finish();
  };

  const deliver = (opcode: number, payload: Buffer) => {
    if (opcode === 0x9) {
      if (!closed && socket.writable) socket.write(frame(0xA, payload));
      return;
    }
    if (opcode === 0xA) return;
    if (opcode === 0x8) {
      if (!closed && socket.writable) socket.end(frame(0x8, payload.length >= 2 ? payload.subarray(0, 2) : closePayload(1000, "")));
      finish();
      return;
    }
    if (opcode !== 0x1 && opcode !== 0x2) return protocolError(1002, "Unsupported frame");
    if (socket.isPaused?.()) socket.resume();
    const binary = opcode === 0x2;
    if (messageHandler) messageHandler(payload, binary);
    else if (pendingMessages.length < 8) pendingMessages.push([payload, binary]);
  };

  const drain = () => {
    while (!closed) {
      if (buffer.length < 2) return;
      const first = buffer[0]!;
      const second = buffer[1]!;
      const fin = (first & 0x80) !== 0;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let length = second & 0x7f;
      let offset = 2;
      if ((first & 0x70) !== 0) return protocolError(1002, "Reserved bits set");
      if (!masked) return protocolError(1002, "Client frames must be masked");
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buffer.length < 10) return;
        const large = buffer.readBigUInt64BE(2);
        if (large > BigInt(maxPayload)) return protocolError(1009, "Message too large");
        length = Number(large);
        offset = 10;
      }
      const control = opcode >= 0x8;
      if (control && (!fin || length > 125)) return protocolError(1002, "Invalid control frame");
      if (length > maxPayload) return protocolError(1009, "Message too large");
      if (buffer.length < offset + 4 + length) return;
      const mask = buffer.subarray(offset, offset + 4);
      offset += 4;
      const payload = Buffer.allocUnsafe(length);
      for (let index = 0; index < length; index += 1) payload[index] = buffer[offset + index]! ^ mask[index % 4]!;
      buffer = buffer.subarray(offset + length);
      if (control) {
        if (opcode === 0x8 || opcode === 0x9 || opcode === 0xA) deliver(opcode, payload);
        else return protocolError(1002, "Unsupported control frame");
        continue;
      }
      if (opcode === 0x0) {
        if (fragmentOpcode === null) return protocolError(1002, "Unexpected continuation");
        fragmentSize += payload.length;
        if (fragmentSize > maxPayload) return protocolError(1009, "Message too large");
        fragments.push(payload);
        if (fin) {
          const complete = Buffer.concat(fragments);
          const messageOpcode = fragmentOpcode;
          fragments = [];
          fragmentOpcode = null;
          fragmentSize = 0;
          deliver(messageOpcode, complete);
        }
        continue;
      }
      if (fragmentOpcode !== null) return protocolError(1002, "Interleaved data frames");
      if (fin) {
        deliver(opcode, payload);
      } else {
        fragmentOpcode = opcode;
        fragmentSize = length;
        fragments = [payload];
      }
    }
  };

  function onData(chunk: Buffer) {
    buffer = buffer.length > 0 ? Buffer.concat([buffer, chunk]) : chunk;
    drain();
  }
  function onSocketClose() { finish(); }
  function onSocketError() { finish(); }

  socket.on("data", onData);
  socket.on("close", onSocketClose);
  socket.on("end", onSocketClose);
  socket.on("error", onSocketError);
  drain();
  return connection;
}
