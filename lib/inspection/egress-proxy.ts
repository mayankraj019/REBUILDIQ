import http from 'node:http';
import net from 'node:net';
import {
  resolveAndPinDestination,
  validateUrlPolicySyntax,
  isPrivateOrRestrictedIp,
  type DnsLookupFn,
} from '@/lib/jobs/ssrf';
import { logger } from '@/lib/logger';

const log = logger.forContext('SsrfEgressProxy');

const SENSITIVE_OUTBOUND_HEADERS = [
  'cookie',
  'authorization',
  'proxy-authorization',
  'proxy-connection',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-real-ip',
  'x-supabase-auth',
];

export interface BlockedEgressEvent {
  url: string;
  code: string;
  reason: string;
  timestamp: string;
}

export interface EgressProxyOptions {
  resolveDns?: boolean;
  dnsLookup?: DnsLookupFn;
  blockedInternalHosts?: string[];
  allowTestLoopbackPorts?: number[];
  maxRequestBytes?: number;
  maxJobBytes?: number;
  connectTimeoutMs?: number;
  onBlockedAttempt?: (event: BlockedEgressEvent) => void;
}

export interface EgressProxyStats {
  allowedRequests: number;
  blockedAttempts: BlockedEgressEvent[];
  bytesDownloaded: number;
}

/**
 * Network-Layer SSRF Egress Proxy for isolated Playwright Chromium sessions.
 *
 * Forces all Chromium HTTP & HTTPS (CONNECT) traffic through a single socket-level choke point:
 * - Resolves DNS once per hop and connects directly to the validated pinned IP (prevents DNS rebinding).
 * - Blocks loopback, private subnets, cloud metadata, internal services, and disallowed ports/schemes.
 * - Revalidates HTTP 3xx redirect `Location` targets before Chromium follows them.
 * - Strips cookies, credentials, and internal proxy headers.
 * - Enforces hard per-request and per-job downloaded byte limits.
 */
export class SsrfEgressProxy {
  private server: http.Server | null = null;
  private boundPort: number | null = null;
  private readonly activeSockets = new Set<net.Socket>();
  private allowedRequests = 0;
  private bytesDownloaded = 0;
  private readonly blockedAttempts: BlockedEgressEvent[] = [];

  private readonly maxRequestBytes: number;
  private readonly maxJobBytes: number;
  private readonly connectTimeoutMs: number;

  constructor(private readonly options: EgressProxyOptions = {}) {
    this.maxRequestBytes = options.maxRequestBytes ?? 10 * 1024 * 1024; // 10 MB per resource
    this.maxJobBytes = options.maxJobBytes ?? 25 * 1024 * 1024; // 25 MB total per job
    this.connectTimeoutMs = options.connectTimeoutMs ?? 15_000;
  }

  get proxyUrl(): string {
    if (this.boundPort === null) {
      throw new Error('SsrfEgressProxy is not listening');
    }
    return `http://127.0.0.1:${this.boundPort}`;
  }

  getStats(): EgressProxyStats {
    return {
      allowedRequests: this.allowedRequests,
      blockedAttempts: [...this.blockedAttempts],
      bytesDownloaded: this.bytesDownloaded,
    };
  }

  private recordBlock(url: string, err: unknown): BlockedEgressEvent {
    const errObj = err as { code?: string; message?: string } | null;
    const event: BlockedEgressEvent = {
      url,
      code: errObj?.code || 'SSRF_VIOLATION',
      reason:
        err instanceof Error
          ? err.message
          : typeof errObj?.message === 'string'
          ? errObj.message
          : String(err),
      timestamp: new Date().toISOString(),
    };
    this.blockedAttempts.push(event);
    log.warn('Blocked disallowed browser egress attempt', event);
    if (this.options.onBlockedAttempt) {
      this.options.onBlockedAttempt(event);
    }
    return event;
  }

  async start(): Promise<string> {
    if (this.server) {
      return this.proxyUrl;
    }

    const server = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });

    server.on('connect', (req, clientSocket, head) => {
      void this.handleConnectTunnel(req, clientSocket as net.Socket, head);
    });

    server.on('connection', (socket) => {
      this.activeSockets.add(socket);
      socket.on('close', () => {
        this.activeSockets.delete(socket);
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolve();
      });
    });

    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Failed to bind SsrfEgressProxy to ephemeral port');
    }

    this.server = server;
    this.boundPort = address.port;
    return this.proxyUrl;
  }

  async stop(): Promise<void> {
    for (const sock of this.activeSockets) {
      sock.destroy();
    }
    this.activeSockets.clear();

    if (this.server) {
      const srv = this.server;
      this.server = null;
      this.boundPort = null;
      await new Promise<void>((resolve) => {
        srv.close(() => resolve());
        if (typeof (srv as any).closeAllConnections === 'function') {
          (srv as any).closeAllConnections();
        }
      });
    }
  }

  private async handleHttpRequest(
    clientReq: http.IncomingMessage,
    clientRes: http.ServerResponse
  ): Promise<void> {
    const rawTargetUrl = clientReq.url || '';

    if (this.bytesDownloaded >= this.maxJobBytes) {
      this.recordBlock(rawTargetUrl, {
        code: 'DOWNLOAD_QUOTA_EXCEEDED',
        message: 'Total downloaded data limit for analysis job exceeded',
      });
      clientRes.writeHead(413, { 'Content-Type': 'text/plain' });
      clientRes.end('Job download byte quota exceeded');
      return;
    }

    let pinned;
    try {
      pinned = await resolveAndPinDestination(rawTargetUrl, {
        resolveDns: this.options.resolveDns ?? true,
        dnsLookup: this.options.dnsLookup,
        blockedInternalHosts: this.options.blockedInternalHosts,
        allowTestLoopbackPorts: this.options.allowTestLoopbackPorts,
      });
    } catch (err) {
      const event = this.recordBlock(rawTargetUrl, err);
      clientRes.writeHead(403, {
        'Content-Type': 'text/plain',
        'X-RebuildIQ-SSRF-Blocked': event.code,
      });
      clientRes.end(`Blocked by SSRF Egress Policy: ${event.reason}`);
      return;
    }

    const cleanHeaders: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(clientReq.headers)) {
      if (v === undefined) continue;
      if (SENSITIVE_OUTBOUND_HEADERS.includes(k.toLowerCase())) continue;
      cleanHeaders[k] = v;
    }
    cleanHeaders.host = pinned.parsedUrl.host;

    const targetPath = `${pinned.parsedUrl.pathname}${pinned.parsedUrl.search}`;

    const upstreamReq = http.request(
      {
        host: pinned.pinnedAddress || pinned.hostname,
        hostname: pinned.hostname,
        port: pinned.port,
        path: targetPath || '/',
        method: clientReq.method || 'GET',
        headers: cleanHeaders,
        timeout: this.connectTimeoutMs,
        lookup: pinned.pinnedAddress
          ? ((_hostname: unknown, _opts: unknown, cb: (...args: any[]) => void) => {
              // Strict IP pinning at socket connection time (zero second DNS lookup)
              cb(null, pinned.pinnedAddress, pinned.family);
            }) as any
          : undefined,
      },
      (upstreamRes) => {
        const status = upstreamRes.statusCode ?? 200;

        // Revalidate 3xx redirect destinations before passing redirect header back
        if (status >= 300 && status < 400 && upstreamRes.headers.location) {
          try {
            const resolvedRedirect = new URL(
              upstreamRes.headers.location,
              pinned.parsedUrl.toString()
            ).toString();
            validateUrlPolicySyntax(resolvedRedirect, {
              blockedInternalHosts: this.options.blockedInternalHosts,
              allowTestLoopbackPorts: this.options.allowTestLoopbackPorts,
            });
          } catch (redirErr) {
            upstreamRes.destroy();
            const event = this.recordBlock(
              String(upstreamRes.headers.location),
              {
                code: 'SSRF_REDIRECT_BLOCKED',
                message:
                  redirErr instanceof Error
                    ? `Blocked redirect target: ${redirErr.message}`
                    : 'Blocked disallowed redirect target',
              }
            );
            clientRes.writeHead(403, {
              'Content-Type': 'text/plain',
              'X-RebuildIQ-SSRF-Blocked': event.code,
            });
            clientRes.end(`Blocked by SSRF Redirect Policy: ${event.reason}`);
            return;
          }
        }

        const remoteIp = upstreamRes.socket?.remoteAddress;
        const isAllowedTestLoopback =
          this.options.allowTestLoopbackPorts?.includes(pinned.port) ?? false;
        if (!isAllowedTestLoopback && remoteIp && isPrivateOrRestrictedIp(remoteIp)) {
          upstreamRes.destroy();
          const event = this.recordBlock(rawTargetUrl, {
            code: 'SSRF_SOCKET_VIOLATION',
            message: `Socket connected to restricted peer IP ${remoteIp}`,
          });
          clientRes.writeHead(403, {
            'Content-Type': 'text/plain',
            'X-RebuildIQ-SSRF-Blocked': event.code,
          });
          clientRes.end(`Blocked socket peer ${remoteIp}`);
          return;
        }

        this.allowedRequests += 1;
        clientRes.writeHead(status, upstreamRes.headers);

        let requestBytes = 0;
        upstreamRes.on('data', (chunk: Buffer) => {
          requestBytes += chunk.length;
          this.bytesDownloaded += chunk.length;
          if (
            requestBytes > this.maxRequestBytes ||
            this.bytesDownloaded > this.maxJobBytes
          ) {
            upstreamRes.destroy();
            clientRes.destroy();
            this.recordBlock(rawTargetUrl, {
              code: 'DOWNLOAD_QUOTA_EXCEEDED',
              message: `Download exceeded limit (req=${requestBytes}, job=${this.bytesDownloaded})`,
            });
          }
        });

        upstreamRes.pipe(clientRes);
      }
    );

    upstreamReq.on('timeout', () => {
      upstreamReq.destroy(new Error('Upstream socket timeout'));
    });

    upstreamReq.on('error', (err) => {
      if (!clientRes.headersSent) {
        clientRes.writeHead(502, { 'Content-Type': 'text/plain' });
        clientRes.end(`Upstream connection failed: ${err.message}`);
      } else {
        clientRes.destroy();
      }
    });

    clientReq.pipe(upstreamReq);
  }

  private async handleConnectTunnel(
    req: http.IncomingMessage,
    clientSocket: net.Socket,
    head: Buffer
  ): Promise<void> {
    const authority = req.url || '';
    const lastColon = authority.lastIndexOf(':');
    const hostPart = lastColon > 0 ? authority.slice(0, lastColon) : authority;
    const portPart = lastColon > 0 ? authority.slice(lastColon + 1) : '443';
    const syntheticUrl = `https://${hostPart}:${portPart}/`;

    if (this.bytesDownloaded >= this.maxJobBytes) {
      this.recordBlock(syntheticUrl, {
        code: 'DOWNLOAD_QUOTA_EXCEEDED',
        message: 'Total downloaded data limit exceeded before tunnel establishment',
      });
      clientSocket.write('HTTP/1.1 413 Payload Too Large\r\n\r\n');
      clientSocket.destroy();
      return;
    }

    let pinned;
    try {
      pinned = await resolveAndPinDestination(syntheticUrl, {
        resolveDns: this.options.resolveDns ?? true,
        dnsLookup: this.options.dnsLookup,
        blockedInternalHosts: this.options.blockedInternalHosts,
        allowTestLoopbackPorts: this.options.allowTestLoopbackPorts,
      });
    } catch (err) {
      const event = this.recordBlock(syntheticUrl, err);
      clientSocket.write(
        `HTTP/1.1 403 Forbidden\r\nX-RebuildIQ-SSRF-Blocked: ${event.code}\r\n\r\n`
      );
      clientSocket.destroy();
      return;
    }

    const targetSocket = net.connect({
      host: pinned.pinnedAddress || pinned.hostname,
      port: pinned.port,
      family: pinned.family,
    });
    targetSocket.setTimeout(this.connectTimeoutMs);
    this.activeSockets.add(targetSocket);

    targetSocket.once('connect', () => {
      const remoteIp = targetSocket.remoteAddress;
      const isAllowedTestLoopback =
        this.options.allowTestLoopbackPorts?.includes(pinned.port) ?? false;
      if (!isAllowedTestLoopback && remoteIp && isPrivateOrRestrictedIp(remoteIp)) {
        this.recordBlock(syntheticUrl, {
          code: 'SSRF_SOCKET_VIOLATION',
          message: `CONNECT peer IP ${remoteIp} is restricted`,
        });
        targetSocket.destroy();
        clientSocket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        clientSocket.destroy();
        return;
      }

      this.allowedRequests += 1;
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length > 0) {
        targetSocket.write(head);
      }

      targetSocket.on('data', (chunk: Buffer) => {
        this.bytesDownloaded += chunk.length;
        if (this.bytesDownloaded > this.maxJobBytes) {
          targetSocket.destroy();
          clientSocket.destroy();
        }
      });

      targetSocket.pipe(clientSocket);
      clientSocket.pipe(targetSocket);
    });

    targetSocket.on('timeout', () => {
      targetSocket.destroy();
      clientSocket.destroy();
    });
    targetSocket.on('error', () => {
      clientSocket.destroy();
    });
    clientSocket.on('error', () => {
      targetSocket.destroy();
    });
    targetSocket.on('close', () => {
      this.activeSockets.delete(targetSocket);
    });
  }
}
