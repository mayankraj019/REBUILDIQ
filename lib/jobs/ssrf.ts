import dns from 'node:dns/promises';
import net from 'node:net';
import { SSRFError } from '@/lib/errors';
import { detectObviousPrivateHost } from '@/lib/analysis/types';
import { CategorizedJobError } from './errors';

export type DnsLookupFn = (
  hostname: string
) => Promise<Array<{ address: string; family: number }>>;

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
    inCidr('0.0.0.0', 8) || // "This" network
    inCidr('10.0.0.0', 8) || // RFC 1918
    inCidr('100.64.0.0', 10) || // CGNAT
    inCidr('127.0.0.0', 8) || // Loopback
    inCidr('169.254.0.0', 16) || // Link-local / Cloud metadata
    inCidr('172.16.0.0', 12) || // RFC 1918
    inCidr('192.0.0.0', 24) || // IETF protocol assignments
    inCidr('192.0.2.0', 24) || // TEST-NET-1
    inCidr('192.168.0.0', 16) || // RFC 1918
    inCidr('198.18.0.0', 15) || // Benchmark testing
    inCidr('198.51.100.0', 24) || // TEST-NET-2
    inCidr('203.0.113.0', 24) || // TEST-NET-3
    inCidr('224.0.0.0', 4) // Multicast & reserved
  );
}

export function isPrivateOrRestrictedIp(ip: string): boolean {
  const trimmed = ip.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (net.isIPv4(trimmed)) {
    return isPrivateIpv4(trimmed);
  }
  if (net.isIPv6(trimmed)) {
    if (trimmed === '::' || trimmed === '::1') return true;
    // IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1)
    if (trimmed.startsWith('::ffff:')) {
      const mapped = trimmed.slice('::ffff:'.length);
      if (net.isIPv4(mapped)) {
        return isPrivateIpv4(mapped);
      }
      return true;
    }
    // Link-local fe80::/10, Unique-local fc00::/7, Multicast ff00::/8
    if (
      trimmed.startsWith('fe8') ||
      trimmed.startsWith('fe9') ||
      trimmed.startsWith('fea') ||
      trimmed.startsWith('feb') ||
      trimmed.startsWith('fc') ||
      trimmed.startsWith('fd') ||
      trimmed.startsWith('ff')
    ) {
      return true;
    }
  }
  return false;
}

export interface SsrfValidationOptions {
  resolveDns?: boolean;
  dnsLookup?: DnsLookupFn;
  timeoutMs?: number;
}

const defaultDnsLookup: DnsLookupFn = async (hostname) => {
  const records = await dns.lookup(hostname, { all: true });
  return records.map((r) => ({ address: r.address, family: r.family }));
};

/**
 * Validates target URL against SSRF rules: scheme, ports, literal hostnames,
 * and resolved DNS records against private/loopback/metadata IP ranges.
 */
export async function validatePublicTargetUrl(
  urlString: string,
  options: SsrfValidationOptions = {}
): Promise<{ normalizedDomain: string; resolvedAddresses: string[] }> {
  let parsed: URL;
  try {
    parsed = new URL(urlString);
  } catch {
    throw new CategorizedJobError('Invalid target URL', 'INVALID_URL', 'PERMANENT', false, 400);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new CategorizedJobError(
      'Only HTTP and HTTPS protocols are allowed',
      'INVALID_URL',
      'PERMANENT',
      false,
      400
    );
  }

  const obviousHostError = detectObviousPrivateHost(urlString);
  if (obviousHostError) {
    throw new SSRFError(obviousHostError);
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (net.isIP(hostname) && isPrivateOrRestrictedIp(hostname)) {
    throw new SSRFError(
      `IP destination "${hostname}" is in a private or restricted network range.`
    );
  }

  const normalizedDomain = hostname.replace(/^www\./, '');
  const ssrfEnabled = process.env.ENABLE_SSRF_FIREWALL !== 'false';
  const shouldResolveDns =
    options.resolveDns ?? (ssrfEnabled && process.env.NODE_ENV !== 'test');

  if (!shouldResolveDns || net.isIP(hostname)) {
    return {
      normalizedDomain,
      resolvedAddresses: net.isIP(hostname) ? [hostname] : [],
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

  return {
    normalizedDomain,
    resolvedAddresses: records.map((r) => r.address),
  };
}
