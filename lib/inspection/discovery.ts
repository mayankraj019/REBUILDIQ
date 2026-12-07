import { normalizeDomainFromUrl, normalizePageUrl } from '@/lib/db/state-machine';
import { validateUrlPolicySyntax, type SsrfValidationOptions } from '@/lib/jobs/ssrf';

export interface ExtractedLinkCandidate {
  href: string;
  text?: string;
  inHeaderOrNav?: boolean;
  inFooter?: boolean;
  rel?: string;
}

export interface DynamicNavigationSignals {
  hasClientSideRouting: boolean;
  frameworkHint: string | null;
  interactiveNavButtonCount: number;
  hashRouteCount: number;
}

export type CandidateSkipReason =
  | 'DUPLICATE_ROUTE'
  | 'UNSUPPORTED_SCHEME'
  | 'SSRF_BLOCKED'
  | 'EXTERNAL_DOMAIN'
  | 'AUTH_OR_ACTION_LINK'
  | 'NON_HTML_ASSET'
  | 'QUERY_EXPLOSION_GUARD'
  | 'MAX_DEPTH_REACHED'
  | 'MAX_PAGES_REACHED'
  | 'TIME_BUDGET_REACHED'
  | 'EXTERNAL_REDIRECT_SKIPPED';

export interface AcceptedNavigationCandidate {
  url: string;
  normalizedUrl: string;
  depth: number;
  priorityScore: number;
  inHeaderOrNav: boolean;
  label: string;
  discoveredFrom: string;
}

export interface RejectedOrSkippedCandidate {
  url: string;
  normalizedUrl: string | null;
  depth: number;
  reason: CandidateSkipReason;
  classification: 'EXTERNAL' | 'BLOCKED' | 'SKIPPED';
  discoveredFrom: string;
}

export interface LinkClassificationResult {
  accepted: AcceptedNavigationCandidate[];
  skipped: RejectedOrSkippedCandidate[];
  duplicateCollapsedCount: number;
  externalLinksCount: number;
  securityBlockedCount: number;
}

const AUTH_OR_ACTION_PATH_REGEX = /\/(?:logout|log-out|signout|sign-out|signin|sign-in|login|log-in|register|signup|sign-up|oauth|auth|sso|unsubscribe|cart\/add|checkout|wp-admin|delete-account)(?:$|[/?#])/i;
const NON_HTML_ASSET_REGEX = /\.(?:pdf|zip|tar|gz|tgz|rar|7z|exe|dmg|pkg|deb|rpm|iso|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|eot|mp4|webm|mp3|wav|avi|mov|csv|xlsx?|docx?|pptx?)(?:$|\?)/i;

function computeCandidatePriority(candidate: ExtractedLinkCandidate, parsed: URL): number {
  let score = 0;
  if (candidate.inHeaderOrNav) score += 100;
  if (!candidate.inFooter) score += 20;
  if (!parsed.search) score += 30;
  const pathSegments = parsed.pathname.split('/').filter(Boolean).length;
  score += Math.max(0, 15 - pathSegments * 3);
  if (candidate.rel && /nofollow/i.test(candidate.rel)) score -= 10;
  return score;
}

/**
 * Classifies and filters raw extracted link candidates using strict URL normalization,
 * domain scoping, non-navigation asset filtering, and SSRF policy checks.
 * Distinguishes high-signal navigation links from external, auth, duplicate, and hostile links.
 */
export function classifyAndFilterCandidateLinks(params: {
  sourceUrl: string;
  sourceDepth: number;
  rootNormalizedDomain: string;
  candidates: ExtractedLinkCandidate[];
  alreadyKnownUrls: Set<string>;
  ssrfOptions?: Pick<SsrfValidationOptions, 'blockedInternalHosts' | 'allowTestLoopbackPorts'>;
}): LinkClassificationResult {
  const {
    sourceUrl,
    sourceDepth,
    rootNormalizedDomain,
    candidates,
    alreadyKnownUrls,
    ssrfOptions,
  } = params;

  const targetDepth = sourceDepth + 1;
  const acceptedMap = new Map<string, AcceptedNavigationCandidate>();
  const skipped: RejectedOrSkippedCandidate[] = [];
  const seenRejected = new Set<string>();
  let duplicateCollapsedCount = 0;
  let externalLinksCount = 0;
  let securityBlockedCount = 0;

  for (const rawCandidate of candidates) {
    const rawHref = (rawCandidate.href || '').trim();
    if (!rawHref) continue;

    // 1. Check basic URL parsing & scheme before normalization
    let parsedRaw: URL;
    try {
      parsedRaw = new URL(rawHref, sourceUrl);
    } catch {
      if (!seenRejected.has(rawHref)) {
        seenRejected.add(rawHref);
        skipped.push({
          url: rawHref.slice(0, 500),
          normalizedUrl: null,
          depth: targetDepth,
          reason: 'UNSUPPORTED_SCHEME',
          classification: 'BLOCKED',
          discoveredFrom: sourceUrl,
        });
        securityBlockedCount += 1;
      }
      continue;
    }

    const scheme = parsedRaw.protocol.toLowerCase();
    if (scheme !== 'http:' && scheme !== 'https:') {
      if (!seenRejected.has(rawHref)) {
        seenRejected.add(rawHref);
        skipped.push({
          url: rawHref.slice(0, 500),
          normalizedUrl: null,
          depth: targetDepth,
          reason: 'UNSUPPORTED_SCHEME',
          classification: 'BLOCKED',
          discoveredFrom: sourceUrl,
        });
        securityBlockedCount += 1;
      }
      continue;
    }

    // 2. Validate destination against SSRF & internal service policy (Phase 8 controls)
    try {
      validateUrlPolicySyntax(parsedRaw.toString(), ssrfOptions);
    } catch {
      const safePreview = parsedRaw.toString().replace(/\/\/[^@/]+@/, '//[redacted]@');
      if (!seenRejected.has(safePreview)) {
        seenRejected.add(safePreview);
        skipped.push({
          url: safePreview,
          normalizedUrl: null,
          depth: targetDepth,
          reason: 'SSRF_BLOCKED',
          classification: 'BLOCKED',
          discoveredFrom: sourceUrl,
        });
        securityBlockedCount += 1;
      }
      continue;
    }

    // 3. Canonicalize & strip hash fragments / tracking query params
    const canonical = normalizePageUrl(parsedRaw.toString());
    const parsedCanonical = new URL(canonical);

    // 4. Separate external domains from same-site links
    const linkDomain = normalizeDomainFromUrl(canonical);
    if (linkDomain !== rootNormalizedDomain) {
      if (!seenRejected.has(canonical)) {
        seenRejected.add(canonical);
        externalLinksCount += 1;
        skipped.push({
          url: canonical,
          normalizedUrl: canonical,
          depth: targetDepth,
          reason: 'EXTERNAL_DOMAIN',
          classification: 'EXTERNAL',
          discoveredFrom: sourceUrl,
        });
      }
      continue;
    }

    // 5. Deduplicate against previously visited/queued URLs and current batch
    if (alreadyKnownUrls.has(canonical) || acceptedMap.has(canonical)) {
      duplicateCollapsedCount += 1;
      continue;
    }

    // 6. Filter out non-HTML assets, auth/logout actions, and query-param explosions
    if (NON_HTML_ASSET_REGEX.test(parsedCanonical.pathname + parsedCanonical.search)) {
      if (!seenRejected.has(canonical)) {
        seenRejected.add(canonical);
        skipped.push({
          url: canonical,
          normalizedUrl: canonical,
          depth: targetDepth,
          reason: 'NON_HTML_ASSET',
          classification: 'SKIPPED',
          discoveredFrom: sourceUrl,
        });
      }
      continue;
    }

    if (AUTH_OR_ACTION_PATH_REGEX.test(parsedCanonical.pathname)) {
      if (!seenRejected.has(canonical)) {
        seenRejected.add(canonical);
        skipped.push({
          url: canonical,
          normalizedUrl: canonical,
          depth: targetDepth,
          reason: 'AUTH_OR_ACTION_LINK',
          classification: 'SKIPPED',
          discoveredFrom: sourceUrl,
        });
      }
      continue;
    }

    if (Array.from(parsedCanonical.searchParams.keys()).length > 5) {
      if (!seenRejected.has(canonical)) {
        seenRejected.add(canonical);
        skipped.push({
          url: canonical,
          normalizedUrl: canonical,
          depth: targetDepth,
          reason: 'QUERY_EXPLOSION_GUARD',
          classification: 'SKIPPED',
          discoveredFrom: sourceUrl,
        });
      }
      continue;
    }

    acceptedMap.set(canonical, {
      url: canonical,
      normalizedUrl: canonical,
      depth: targetDepth,
      priorityScore: computeCandidatePriority(rawCandidate, parsedCanonical),
      inHeaderOrNav: Boolean(rawCandidate.inHeaderOrNav),
      label: (rawCandidate.text || '').trim().slice(0, 120),
      discoveredFrom: sourceUrl,
    });
  }

  // Prioritize navigation/header links cleanly ahead of footer/parameterized links
  const accepted = Array.from(acceptedMap.values()).sort(
    (a, b) => b.priorityScore - a.priorityScore
  );

  return {
    accepted,
    skipped,
    duplicateCollapsedCount,
    externalLinksCount,
    securityBlockedCount,
  };
}
