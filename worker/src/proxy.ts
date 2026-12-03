import { Agent, fetch as proxyFetch } from 'undici';
import { openTunnel } from './proxy-tunnel';

interface ProxyRoute {
  endpoint: URL;
  hosts: Set<string>;
}

export class OutboundRoutes {
  private readonly routes = new Map<string, ProxyRoute>();
  private invalid = false;

  constructor(config?: string) {
    if (!config) return;
    try {
      const entries: unknown = JSON.parse(config);
      if (!entries || typeof entries !== 'object' || Array.isArray(entries)) throw new Error();
      for (const [name, value] of Object.entries(entries)) {
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(name) || name === 'DIRECT') throw new Error();
        const endpoint = new URL(value.url);
        if (!['http:', 'socks5:'].includes(endpoint.protocol) || !endpoint.hostname ||
            !['', '/'].includes(endpoint.pathname) || endpoint.search || endpoint.hash) throw new Error();
        // Validate credentials up front without surfacing them in transport errors.
        decodeURIComponent(endpoint.username);
        decodeURIComponent(endpoint.password);
        const hosts: unknown = value.hosts;
        if (!Array.isArray(hosts) || !hosts.length ||
            !hosts.every(host => typeof host === 'string' && /^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/i.test(host))) throw new Error();
        this.routes.set(name, { endpoint, hosts: new Set(hosts.map(host => host.toLowerCase())) });
      }
    } catch {
      this.routes.clear();
      this.invalid = true;
    }
  }

  get enabled() { return this.routes.size > 0; }

  resolve(url: URL, ...selections: unknown[]): ProxyRoute | undefined {
    const requested = new Set(selections.filter(value => value !== undefined && value !== null && value !== ''));
    if (!requested.size) return;
    if (requested.size > 1) throw new Error('Conflicting outbound proxy selections');
    const [name] = requested;
    if (name === 'DIRECT') return;
    if (this.invalid) throw new Error('Outbound proxy configuration is invalid');
    const route = typeof name === 'string' ? this.routes.get(name) : undefined;
    if (!route) throw new Error('Outbound proxy is not configured; use a configured alias or DIRECT');
    this.checkTarget(route, url);
    return route;
  }

  private checkTarget(route: ProxyRoute, url: URL) {
    const port = url.port || (url.protocol === 'https:' ? '443' : '80');
    if (!((url.protocol === 'https:' && port === '443') || (url.protocol === 'http:' && port === '80')) ||
        url.username || url.password || !route.hosts.has(url.hostname)) {
      throw new Error('Outbound proxy destination is not allowed');
    }
  }

  async send<T>(
    route: ProxyRoute,
    url: URL,
    options: { method: string; headers?: Record<string, string>; body?: string; signal: AbortSignal },
    read: (response: Awaited<ReturnType<typeof proxyFetch>>) => Promise<T>,
    countRedirect: () => void,
  ): Promise<T> {
    const dispatcher = new Agent({
      connections: 1,
      connect: ({ hostname, port, protocol }, callback) => {
        const tls = protocol === 'https:';
        const signal = AbortSignal.any([options.signal, AbortSignal.timeout(8000)]);
        void openTunnel(route.endpoint, hostname, Number(port || (tls ? 443 : 80)), tls, signal)
          .then(socket => callback(null, socket), () => callback(new Error('Outbound proxy tunnel failed'), null));
      },
    });
    const headers = { ...options.headers };
    // Let the transport construct hop-by-hop headers and supply its own proxy credentials.
    for (const key of Object.keys(headers)) {
      if (/^(host|connection|upgrade|proxy-.*|transfer-encoding|content-length)$/i.test(key)) delete headers[key];
    }
    let { method, body } = options;
    try {
      for (let redirects = 0; ; redirects++) {
        this.checkTarget(route, url);
        let response;
        try {
          response = await proxyFetch(url, { dispatcher, method, body, headers, signal: options.signal, redirect: 'manual' });
        } catch {
          throw new Error('Outbound proxy request failed');
        }
        const location = response.headers.get('location');
        if (!location || ![301, 302, 303, 307, 308].includes(response.status)) return await read(response);
        await response.body?.cancel();
        if (redirects >= 4) throw new Error('Outbound proxy redirect limit exceeded');
        countRedirect();
        const target = new URL(location, url);
        if (target.origin !== url.origin) {
          // Never replay caller-supplied credentials or other custom headers across origins.
          for (const key of Object.keys(headers)) delete headers[key];
          if (body && (response.status === 307 || response.status === 308)) throw new Error('Cross-origin proxy redirect cannot replay a request body');
        }
        if ((response.status === 303 && method !== 'HEAD') || ([301, 302].includes(response.status) && method === 'POST')) {
          method = 'GET';
          body = undefined;
          for (const key of Object.keys(headers)) if (/^content-/i.test(key)) delete headers[key];
        } else if (target.origin !== url.origin && body !== undefined) {
          throw new Error('Cross-origin proxy redirect cannot replay a request body');
        }
        url = target;
      }
    } finally {
      await dispatcher.destroy().catch(() => undefined);
    }
  }
}
