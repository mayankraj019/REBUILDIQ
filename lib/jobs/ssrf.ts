import dns from 'node:dns/promises';
import net from 'node:net';
import { SSRFError } from '@/lib/errors';
import { detectObviousPrivateHost } from '@/lib/analysis/types';
import { CategorizedJobError } from './errors';

export type DnsLookupFn = (
  hostname: string
) => Promise<Array<{ address: string; family: number }>>;

const ALLOWED_PORTS = new Set([80, 443, 8080, 8443]);

const BLOCKED_HOSTNAME_EXACT = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'metadata.azure.internal',
  'host.docker.internal',
  'gateway.docker.internal',
  'kubernetes',
  'kubernetes.default',
  'kubernetes.default.svc',
]);

const BLOCKED_HOSTNAME_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.localdomain',
  '.home.arpa',
  '.arpa',
  '.svc',
  '.cluster.local',
];

function ipv4ToInt(ip: string): number {
  const parts = ip.split('.').map((p) => Number.parseInt(p, 10));
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

function isPrivateIpv4(ip: string): boolean {
  if (!net.isIPv4(ip)) return false;
  const num = ipv4ToInt(ip);
  const inCidr = (base: string, maskBits: number) => {
    const mask = maskBits === 0 ? 0 : (~0 << (32 - maskBits)) >>> 0;
    return (num & mask) === (ipv4ToInt(base) & mask);
  };

  return (
    inCidr('0.0.0.0', 8) || // Current network (RFC 1122)
    inCidr('10.0.0.0', 8) || // Private (RFC 1918)
    inCidr('100.64.0.0', 10) || // CGNAT (RFC 6598) & Alibaba metadata 100.100.100.200
    inCidr('127.0.0.0', 8) || // Loopback (RFC 1122)
    inCidr('169.254.0.0', 16) || // Link-local / Cloud metadata (AWS/GCP/Azure/ECS)
    inCidr('172.16.0.0', 12) || // Private (RFC 1918)
    inCidr('192.0.0.0', 24) || // IETF protocol assignments
    inCidr('192.0.2.0', 24) || // TEST-NET-1
    inCidr('192.168.0.0', 16) || // Private (RFC 1918)
    inCidr('198.18.0.0', 15) || // Benchmark testing
    inCidr('198.51.100.0', 24) || // TEST-NET-2
    inCidr('203.0.113.0', 24) || // TEST-NET-3
    inCidr('224.0.0.0', 4) || // Multicast & Class E reserved (includes 240.0.0.0/4 & broadcast)
    ip === '255.255.255.255'
  );
}

function decodeIpv4FromHexGroups(highHex: string, lowHex: string): string | null {
  const high = Number.parseInt(highHex, 16);
  const low = Number.parseInt(lowHex, 16);
  if (!Number.isFinite(high) || !Number.isFinite(low)) return null;
  return `${(high >> 8) & 0xff}.${high & 0xff}.${(low >> 8) & 0xff}.${low & 0xff}`;
}

export function isPrivateOrRestrictedIp(ip: string): boolean {
  const trimmed = ip.trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  if (net.isIPv4(trimmed)) {
    return isPrivateIpv4(trimmed);
  }
  if (net.isIPv6(trimmed)) {
    if (trimmed === '::' || trimmed === '::1') return true;
    // IPv4-mapped IPv6 in dotted (::ffff:127.0.0.1) or normalized hex (::ffff:7f00:1) form
    if (trimmed.startsWith('::ffff:')) {
      const mapped = trimmed.slice('::ffff:'.length);
      if (net.isIPv4(mapped)) {
        return isPrivateIpv4(mapped);
      }
      const hexPair = mapped.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
      if (hexPair) {
        const ipv4 = decodeIpv4FromHexGroups(hexPair[1], hexPair[2]);
        if (ipv4) return isPrivateIpv4(ipv4);
      }
      return true;
    }
    // AWS IPv6 metadata endpoint (fd00:ec2::254) falls inside fc00::/7
    if (
      trimmed.startsWith('fe8') ||
      trimmed.startsWith('fe9') ||
      trimmed.startsWith('fea') ||
      trimmed.startsWith('feb') ||
      trimmed.startsWith('fc') ||
      trimmed.startsWith('fd') ||
      trimmed.startsWith('ff') ||
      trimmed.startsWith('2001:db8:') ||
      trimmed.startsWith('64:ff9b:')
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Collects internal application service hosts from environment variables so inspected websites
 * can never pivot into RebuildIQ's own web tier, Supabase API, Postgres DB, or Redis cluster.
 */
export function collectInternalServiceHosts(extraHosts: string[] = []): Set<string> {
  const hosts = new Set<string>(extraHosts.map((h) => h.trim().toLowerCase()).filter(Boolean));
  const envUrls = [
    process.env.APP_URL,
    process.env.NEXT_PUBLIC_APP_URL,
    process.env.NEXT_PUBLIC_SUPABASE_URL,
    process.env.DATABASE_URL,
    process.env.REDIS_URL,
  ];

  for (const candidate of envUrls) {
    if (!candidate || candidate.startsWith('file:')) continue;
    try {
      const parsed = new URL(candidate);
      if (parsed.hostname) {
        hosts.add(parsed.hostname.toLowerCase().replace(/^\[|\]$/g, ''));
      }
    } catch {
      // Ignore non-URL strings
    }
  }

  const configuredBlocked = process.env.INTERNAL_BLOCKED_HOSTS?.split(',') ?? [];
  for (const h of configuredBlocked) {
    const cleaned = h.trim().toLowerCase();
    if (cleaned) hosts.add(cleaned);
  }

  return hosts;
}

export interface SsrfValidationOptions {
  resolveDns?: boolean;
  dnsLookup?: DnsLookupFn;
  timeoutMs?: number;
  blockedInternalHosts?: string[];
  allowTestLoopbackPorts?: number[];
}

export interface PinnedDestination {
  parsedUrl: URL;
  normalizedDomain: string;
  hostname: string;
  port: number;
  pinnedAddress: string;
  family: 4 | 6;
  allAddresses: string[];
}

const defaultDnsLookup: DnsLookupFn = async (hostname) => {
  const records = await dns.lookup(hostname, { all: true });
  return records.map((r) => ({ address: r.address, family: r.family }));
};

function isHostnameBlocked(hostname: string, internalHosts: Set<string>): string | null {
  if (!hostname) {
    return 'Empty target hostname is invalid';
  }
  if (BLOCKED_HOSTNAME_EXACT.has(hostname)) {
    return `Host "${hostname}" is a restricted local or cloud metadata hostname.`;
  }
  if (BLOCKED_HOSTNAME_SUFFIXES.some((suffix) => hostname.endsWith(suffix))) {
    return `Host "${hostname}" uses a restricted internal domain suffix.`;
  }
  if (internalHosts.has(hostname) && hostname !== '127.0.0.1' && hostname !== 'localhost') {
    return `Host "${hostname}" targets an internal application service and is blocked.`;
  }
  // Block single-label internal service names (e.g. "redis", "postgres", "backend")
  if (!net.isIP(hostname) && !hostname.includes('.')) {
    return `Single-label internal hostname "${hostname}" is not permitted.`;
  }
  return null;
}

/**
 * Validates URL syntax, scheme, embedded credentials, allowed port, and hostname/IP policy.
 * Does NOT perform DNS resolution yet.
 */
export function validateUrlPolicySyntax(
  urlString: string,
  options: Pick<SsrfValidationOptions, 'blockedInternalHosts' | 'allowTestLoopbackPorts'> = {}
): { parsedUrl: URL; hostname: string; port: number; normalizedDomain: string; isTestAllowedLoopback: boolean } {
  let parsed: URL;
  try {
    parsed = new URL(urlString);
  } catch {
    throw new CategorizedJobError('Invalid target URL', 'INVALID_URL', 'PERMANENT', false, 400);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new CategorizedJobError(
      `Unsupported URL protocol "${parsed.protocol}". Only HTTP and HTTPS are allowed.`,
      'UNSUPPORTED_SCHEME',
      'PERMANENT',
      false,
      400
    );
  }

  if (parsed.username || parsed.password) {
    throw new CategorizedJobError(
      'URLs containing embedded authentication credentials are not permitted.',
      'INVALID_URL',
      'PERMANENT',
      false,
      400
    );
  }

  const port = parsed.port
    ? Number.parseInt(parsed.port, 10)
    : parsed.protocol === 'https:'
    ? 443
    : 80;

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const testLoopbackPorts = new Set(options.allowTestLoopbackPorts ?? []);
  const isTestAllowedLoopback =
    (hostname === '127.0.0.1' || hostname === '::1') && testLoopbackPorts.has(port);

  if (!isTestAllowedLoopback && !ALLOWED_PORTS.has(port)) {
    throw new SSRFError(
      `Port :${port} is outside the permitted web ports (80, 443, 8080, 8443).`
    );
  }

  if (!isTestAllowedLoopback) {
    const internalHosts = collectInternalServiceHosts(options.blockedInternalHosts);
    const hostViolation = isHostnameBlocked(hostname, internalHosts);
    if (hostViolation) {
      throw new SSRFError(hostViolation);
    }

    const obviousHostError = detectObviousPrivateHost(urlString);
    if (obviousHostError) {
      throw new SSRFError(obviousHostError);
    }

    if (net.isIP(hostname) && isPrivateOrRestrictedIp(hostname)) {
      throw new SSRFError(
        `IP destination "${hostname}" is in a private or restricted network range.`
      );
    }
  }

  return {
    parsedUrl: parsed,
    hostname,
    port,
    normalizedDomain: hostname.replace(/^www\./, ''),
    isTestAllowedLoopback,
  };
}

/**
 * Resolves destination DNS once, validates ALL returned A/AAAA records against SSRF/internal policies,
 * and returns a pinned IP address so downstream sockets never re-resolve (DNS rebinding immune).
 */
export async function resolveAndPinDestination(
  urlString: string,
  options: SsrfValidationOptions = {}
): Promise<PinnedDestination> {
  const { parsedUrl, hostname, port, normalizedDomain, isTestAllowedLoopback } =
    validateUrlPolicySyntax(urlString, options);

  if (isTestAllowedLoopback) {
    const family: 4 | 6 = net.isIPv6(hostname) ? 6 : 4;
    return {
      parsedUrl,
      normalizedDomain,
      hostname,
      port,
      pinnedAddress: hostname,
      family,
      allAddresses: [hostname],
    };
  }

  if (net.isIP(hostname)) {
    return {
      parsedUrl,
      normalizedDomain,
      hostname,
      port,
      pinnedAddress: hostname,
      family: net.isIPv6(hostname) ? 6 : 4,
      allAddresses: [hostname],
    };
  }

  const ssrfEnabled = process.env.ENABLE_SSRF_FIREWALL !== 'false';
  const shouldResolveDns =
    options.resolveDns ?? (ssrfEnabled && process.env.NODE_ENV !== 'test');

  if (!shouldResolveDns) {
    return {
      parsedUrl,
      normalizedDomain,
      hostname,
      port,
      pinnedAddress: '',
      family: 4,
      allAddresses: [],
    };
  }

  const lookupFn = options.dnsLookup ?? defaultDnsLookup;
  const timeoutMs = options.timeoutMs ?? 3000;

  let records: Array<{ address: string; family: number }>;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    records = await Promise.race([
      lookupFn(hostname),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const err = new Error(`DNS resolution timed out for ${hostname}`);
          (err as any).code = 'DNS_TIMEOUT';
          reject(err);
        }, timeoutMs);
      }),
    ]);
  } catch (err: any) {
    if (err?.code === 'ENOTFOUND' || err?.code === 'ENODATA') {
      throw new CategorizedJobError(
        `Domain "${hostname}" could not be resolved (NXDOMAIN)`,
        'DNS_NXDOMAIN',
        'PERMANENT',
        false,
        400
      );
    }
    if (err?.code === 'DNS_TIMEOUT' || err?.code === 'ETIMEDOUT') {
      throw new CategorizedJobError(
        `DNS resolution timed out for "${hostname}"`,
        'DNS_TIMEOUT',
        'TIMEOUT',
        true,
        504
      );
    }
    throw new CategorizedJobError(
      `Temporary DNS lookup failure for "${hostname}": ${err?.message || 'unknown error'}`,
      'EAI_AGAIN',
      'TRANSIENT',
      true,
      503
    );
  } finally {
    if (timer) clearTimeout(timer);
  }

  if (!records || records.length === 0) {
    throw new CategorizedJobError(
      `Domain "${hostname}" resolved zero IP addresses`,
      'DNS_NXDOMAIN',
      'PERMANENT',
      false,
      400
    );
  }

  for (const record of records) {
    if (isPrivateOrRestrictedIp(record.address)) {
      throw new SSRFError(
        `DNS resolution for "${hostname}" pointed to restricted IP "${record.address}" and was blocked.`
      );
    }
  }

  const primary = records[0];
  return {
    parsedUrl,
    normalizedDomain,
    hostname,
    port,
    pinnedAddress: primary.address,
    family: primary.family === 6 ? 6 : 4,
    allAddresses: records.map((r) => r.address),
  };
}

/**
 * Validates target URL against SSRF rules: scheme, ports, literal hostnames,
 * internal services, and resolved DNS records against private/loopback/metadata IP ranges.
 */
export async function validatePublicTargetUrl(
  urlString: string,
  options: SsrfValidationOptions = {}
): Promise<{ normalizedDomain: string; resolvedAddresses: string[] }> {
  const pinned = await resolveAndPinDestination(urlString, options);
  return {
    normalizedDomain: pinned.normalizedDomain,
    resolvedAddresses: pinned.allAddresses,
  };
}
