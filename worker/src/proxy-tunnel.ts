import { connect } from 'cloudflare:sockets';
import { Buffer } from 'node:buffer';
import type { Socket as NodeSocket } from 'node:net';
import { Duplex } from 'node:stream';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// Neither proxy protocol sends tunneled bytes before the client sends its request.
class Handshake {
  private buffer: Uint8Array = new Uint8Array();

  constructor(
    private readonly reader: ReadableStreamDefaultReader<Uint8Array>,
    private readonly writer: WritableStreamDefaultWriter<Uint8Array>,
  ) {}

  send(bytes: Uint8Array) { return this.writer.write(bytes); }

  private async fill() {
    const { done, value } = await this.reader.read();
    if (done || !value) throw new Error('Proxy closed during handshake');
    if (this.buffer.length + value.length > 8192) throw new Error('Proxy handshake is too large');
    const bytes = new Uint8Array(this.buffer.length + value.length);
    bytes.set(this.buffer);
    bytes.set(value, this.buffer.length);
    this.buffer = bytes;
  }

  async bytes(size: number) {
    while (this.buffer.length < size) await this.fill();
    const bytes = this.buffer.subarray(0, size);
    this.buffer = this.buffer.subarray(size);
    return bytes;
  }

  async httpResponse() {
    for (;;) {
      const text = decoder.decode(this.buffer);
      const end = text.indexOf('\r\n\r\n');
      if (end !== -1) {
        if (!/^HTTP\/1\.[01] 200(?: |\r)/.test(text) || end + 4 !== this.buffer.length) {
          throw new Error('HTTP proxy rejected the tunnel');
        }
        this.buffer = new Uint8Array();
        return;
      }
      await this.fill();
    }
  }

  finish() {
    this.reader.releaseLock();
    this.writer.releaseLock();
    if (this.buffer.length) throw new Error('Unexpected data during proxy handshake');
  }
}

async function httpConnect(handshake: Handshake, endpoint: URL, host: string, port: number) {
  const authority = `${host}:${port}`;
  const auth = endpoint.username || endpoint.password
    ? `Proxy-Authorization: Basic ${Buffer.from(`${decodeURIComponent(endpoint.username)}:${decodeURIComponent(endpoint.password)}`).toString('base64')}\r\n`
    : '';
  await handshake.send(encoder.encode(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${auth}\r\n`));
  await handshake.httpResponse();
}

async function socksConnect(handshake: Handshake, endpoint: URL, host: string, port: number) {
  const requiresAuth = Boolean(endpoint.username || endpoint.password);
  await handshake.send(Uint8Array.of(5, 1, requiresAuth ? 2 : 0));
  const [version, method] = await handshake.bytes(2);
  if (version !== 5 || method !== (requiresAuth ? 2 : 0)) throw new Error('SOCKS5 authentication method rejected');
  if (requiresAuth) {
    const username = encoder.encode(decodeURIComponent(endpoint.username));
    const password = encoder.encode(decodeURIComponent(endpoint.password));
    if (!username.length || !password.length || username.length > 255 || password.length > 255) {
      throw new Error('Invalid SOCKS5 credentials');
    }
    await handshake.send(Uint8Array.of(1, username.length, ...username, password.length, ...password));
    const [authVersion, status] = await handshake.bytes(2);
    if (authVersion !== 1 || status !== 0) throw new Error('SOCKS5 authentication failed');
  }
  const name = encoder.encode(host);
  if (!name.length || name.length > 255) throw new Error('SOCKS5 hostname is too long');
  await handshake.send(Uint8Array.of(5, 1, 0, 3, name.length, ...name, port >> 8, port & 255));
  const [replyVersion, reply, reserved, type] = await handshake.bytes(4);
  if (replyVersion !== 5 || reply !== 0 || reserved !== 0) throw new Error('SOCKS5 proxy rejected the tunnel');
  let length: number;
  if (type === 1) length = 4;
  else if (type === 4) length = 16;
  else if (type === 3) [length] = await handshake.bytes(1);
  else throw new Error('Invalid SOCKS5 reply address');
  await handshake.bytes(length + 2);
}

export async function openTunnel(endpoint: URL, host: string, port: number, tls: boolean, signal: AbortSignal): Promise<NodeSocket> {
  signal.throwIfAborted();
  let socket = connect({
    hostname: endpoint.hostname.replace(/^\[|\]$/g, ''),
    port: Number(endpoint.port || (endpoint.protocol === 'socks5:' ? 1080 : 80)),
  }, { secureTransport: tls ? 'starttls' : 'off', allowHalfOpen: false });
  void socket.closed.catch(() => undefined);
  const close = () => { void socket.close().catch(() => undefined); };
  signal.addEventListener('abort', close, { once: true });
  try {
    await socket.opened;
    const handshake = new Handshake(socket.readable.getReader(), socket.writable.getWriter());
    try {
      if (endpoint.protocol === 'socks5:') await socksConnect(handshake, endpoint, host, port);
      else await httpConnect(handshake, endpoint, host, port);
    } finally {
      handshake.finish();
    }
    if (tls) {
      socket = socket.startTls({ expectedServerHostname: host });
      void socket.closed.catch(() => undefined);
      await socket.opened;
    }
    signal.throwIfAborted();
    const stream = Duplex.fromWeb({
      readable: socket.readable as Parameters<typeof Duplex.fromWeb>[0]['readable'],
      writable: socket.writable as Parameters<typeof Duplex.fromWeb>[0]['writable'],
    });
    // Undici only uses ref/unref for idle pooled TCP handles. Workerd owns this handle.
    const transport = Object.assign(stream, { ref: () => stream, unref: () => stream });
    stream.once('close', close);
    return transport as unknown as NodeSocket;
  } catch (error) {
    close();
    throw error;
  } finally {
    signal.removeEventListener('abort', close);
  }
}
