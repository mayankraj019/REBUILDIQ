import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { chromium, type Browser, type BrowserContext, type Route, type Request } from 'playwright';
import type { RecordPageEvidenceInput, RecordScreenshotInput } from '@/lib/db/types';
import { normalizeDomainFromUrl, normalizePageUrl, sha256Hex } from '@/lib/db/state-machine';
import type { ViewportPreset } from '@/lib/analysis/types';
import type { StorageService } from '@/lib/supabase/storage';
import { LocalStorageService } from '@/lib/storage';
import { SSRFError } from '@/lib/errors';
import { logger } from '@/lib/logger';
import { CategorizedJobError, JobCancelledError, JobTimeoutError } from '@/lib/jobs/errors';
import {
  resolveAndPinDestination,
  validateUrlPolicySyntax,
  type DnsLookupFn,
} from '@/lib/jobs/ssrf';
import { SsrfEgressProxy, type BlockedEgressEvent } from './egress-proxy';
import {
  browserEvaluateDomScript,
  browserEvaluateResponsiveSnapshotScript,
  sanitizeExtractedPageData,
  type RawResponsiveViewportSnapshot,
  type SanitizedBrowserExtraction,
} from './extractor';
import {
  buildPageExtractedEvidence,
  probePlaywrightSafeInteractions,
} from './evidence-extractor';
import { detectAccessRestrictionOrCaptcha, sanitizePublicUrl } from './sanitizer';
import type { DynamicNavigationSignals, ExtractedLinkCandidate } from './discovery';
import {
  buildHardenedChromiumArgs,
  buildIsolatedBrowserProcessEnv,
  resolveChromiumExecutablePath,
} from './worker-isolation';

const log = logger.forContext('PlaywrightInspector');

const VIEWPORT_MAP: Record<
  ViewportPreset,
  { width: number; height: number; dbType: 'DESKTOP' | 'TABLET' | 'MOBILE' }
> = {
  desktop: { width: 1280, height: 800, dbType: 'DESKTOP' },
  tablet: { width: 768, height: 1024, dbType: 'TABLET' },
  mobile: { width: 375, height: 812, dbType: 'MOBILE' },
};

const MAX_REDIRECT_HOPS = 5;
const MAX_FULL_PAGE_HEIGHT_PX = 4096;
const DISALLOWED_LINK_PATH_PATTERNS = /\/(?:logout|log-out|signout|sign-out|delete-account)(?:$|[/?#])|\.(?:pdf|zip|exe|dmg|tar|gz|iso|mp4|mov)$/i;

export interface PlaywrightInspectorOptions {
  storage?: StorageService;
  resolveDns?: boolean;
  dnsLookup?: DnsLookupFn;
  blockedInternalHosts?: string[];
  allowTestLoopbackPorts?: number[];
  maxRequestBytes?: number;
  maxJobBytes?: number;
  evalTimeoutMs?: number;
  captureFullPage?: boolean;
  maxMemoryMb?: number;
  executablePath?: string;
}

export interface PageInspectionInput {
  jobId: string;
  userId: string;
  targetUrl: string;
  normalizedDomain: string;
  viewports: ViewportPreset[];
  pageTimeoutMs: number;
  signal: AbortSignal;
  onViewportCaptured?: (viewport: ViewportPreset, index: number, total: number) => Promise<void>;
}

export interface PageInspectionOutput {
  httpStatus: number;
  evidence: RecordPageEvidenceInput;
  discoveredLinks: string[];
  linkCandidates: ExtractedLinkCandidate[];
  dynamicSignals: DynamicNavigationSignals;
  blockedEgressAttempts: BlockedEgressEvent[];
  bytesDownloaded: number;
}

function getRedirectChainLength(request: Request): number {
  let depth = 0;
  let current = request.redirectedFrom();
  while (current) {
    depth += 1;
    current = current.redirectedFrom();
  }
  return depth;
}

/**
 * Isolated Playwright site inspection engine enforced by:
 * - Sanitized zero-secret browser process environment
 * - Dedicated ephemeral `BrowserContext` per job
 * - Local socket-pinning `SsrfEgressProxy` (`--proxy-bypass-list=<-loopback>`)
 * - Route-level URL, redirect chain, header, and scheme interception
 * - DOM depth/node/memory/download caps + passive CAPTCHA/auth detection
 */
export class PlaywrightSiteInspector {
  private readonly storage: StorageService;

  constructor(private readonly options: PlaywrightInspectorOptions = {}) {
    this.storage = options.storage ?? new LocalStorageService();
  }

  async inspectSinglePage(input: PageInspectionInput): Promise<PageInspectionOutput> {
    if (input.signal.aborted) {
      throw input.signal.reason instanceof Error
        ? input.signal.reason
        : new JobCancelledError('Inspection aborted before browser launch');
    }

    // Step 2 & 3: Validate submitted URL and resolve/pin initial destination before browser start
    await resolveAndPinDestination(input.targetUrl, {
      resolveDns: this.options.resolveDns,
      dnsLookup: this.options.dnsLookup,
      blockedInternalHosts: this.options.blockedInternalHosts,
      allowTestLoopbackPorts: this.options.allowTestLoopbackPorts,
      timeoutMs: Math.min(3000, input.pageTimeoutMs),
    });

    const ephemeralHome = await fs.mkdtemp(path.join(os.tmpdir(), 'rebuildiq-browser-'));
    const proxy = new SsrfEgressProxy({
      resolveDns: this.options.resolveDns,
      dnsLookup: this.options.dnsLookup,
      blockedInternalHosts: this.options.blockedInternalHosts,
      allowTestLoopbackPorts: this.options.allowTestLoopbackPorts,
      maxRequestBytes: this.options.maxRequestBytes ?? 10 * 1024 * 1024,
      maxJobBytes: this.options.maxJobBytes ?? 25 * 1024 * 1024,
      connectTimeoutMs: input.pageTimeoutMs,
    });

    let browser: Browser | null = null;
    let context: BrowserContext | null = null;
    let navigationSsrfError: SSRFError | null = null;

    const onAbort = () => {
      if (browser) {
        void browser.close().catch(() => {});
      }
    };
    input.signal.addEventListener('abort', onAbort, { once: true });

    try {
      const proxyUrl = await proxy.start();
      const executablePath =
        this.options.executablePath ?? resolveChromiumExecutablePath();
      const args = [
        ...buildHardenedChromiumArgs(),
        // Force Chromium to route even loopback/localhost traffic through our SSRF Egress Proxy
        '--proxy-bypass-list=<-loopback>',
      ];

      browser = await chromium.launch({
        headless: true,
        executablePath,
        args,
        env: buildIsolatedBrowserProcessEnv(ephemeralHome),
        proxy: {
          server: proxyUrl,
          bypass: '',
        },
        timeout: Math.min(20_000, input.pageTimeoutMs),
      });

      let browserCrashed = false;
      browser.on('disconnected', () => {
        browserCrashed = true;
      });

      // Ephemeral isolated BrowserContext: empty storage/cookies, no downloads, no permissions
      context = await browser.newContext({
        viewport: { width: 1280, height: 800 },
        acceptDownloads: false,
        ignoreHTTPSErrors: false,
        bypassCSP: false,
        javaScriptEnabled: true,
        permissions: [],
        serviceWorkers: 'block',
        userAgent: 'RebuildIQ-Inspector/1.0 (+https://rebuildiq.dev)',
      });

      await context.route('**/*', async (route: Route, request: Request) => {
        if (input.signal.aborted) {
          await route.abort('aborted').catch(() => {});
          return;
        }

        const reqUrl = request.url();
        let isMainNav = false;
        try {
          isMainNav = request.isNavigationRequest() && request.frame().parentFrame() === null;
        } catch {
          isMainNav = false;
        }

        // Enforce redirect hop limit
        if (getRedirectChainLength(request) > MAX_REDIRECT_HOPS) {
          if (isMainNav && !navigationSsrfError) {
            navigationSsrfError = new SSRFError(
              `Exceeded maximum redirect hops (${MAX_REDIRECT_HOPS})`
            );
          }
          await route.abort('blockedbyclient').catch(() => {});
          return;
        }

        try {
          validateUrlPolicySyntax(reqUrl, {
            blockedInternalHosts: this.options.blockedInternalHosts,
            allowTestLoopbackPorts: this.options.allowTestLoopbackPorts,
          });
        } catch (policyErr) {
          if (isMainNav && !navigationSsrfError) {
            navigationSsrfError =
              policyErr instanceof SSRFError
                ? policyErr
                : new SSRFError(
                    policyErr instanceof Error
                      ? policyErr.message
                      : 'Blocked disallowed browser destination'
                  );
          }
          await route.abort('blockedbyclient').catch(() => {});
          return;
        }

        // Strip credential/cookie headers before forwarding
        const safeHeaders: Record<string, string> = {};
        for (const [h, val] of Object.entries(request.headers())) {
          const lower = h.toLowerCase();
          if (
            lower === 'cookie' ||
            lower === 'authorization' ||
            lower === 'x-forwarded-for' ||
            lower === 'x-real-ip'
          ) {
            continue;
          }
          safeHeaders[h] = val;
        }

        await route.continue({ headers: safeHeaders }).catch(() => {});
      });

      const page = await context.newPage();

      // Automatically dismiss dialogs & close rogue popups
      page.on('dialog', (dialog) => {
        void dialog.dismiss().catch(() => {});
      });
      context.on('page', (popup) => {
        void popup.close().catch(() => {});
      });

      let pageCrashed = false;
      page.on('crash', () => {
        pageCrashed = true;
      });

      // Step 4: Navigate to permitted website with strict timeout
      let response;
      try {
        response = await page.goto(input.targetUrl, {
          waitUntil: 'domcontentloaded',
          timeout: input.pageTimeoutMs,
        });
      } catch (navErr: any) {
        if (input.signal.aborted) {
          throw input.signal.reason instanceof Error
            ? input.signal.reason
            : new JobCancelledError('Inspection aborted');
        }
        if (navigationSsrfError) {
          throw navigationSsrfError;
        }
        const ssrfProxyBlock = proxy
          .getStats()
          .blockedAttempts.find((b) =>
            b.code === 'SSRF_VIOLATION' ||
            b.code === 'SSRF_REDIRECT_BLOCKED' ||
            b.code === 'SSRF_SOCKET_VIOLATION'
          );
        if (ssrfProxyBlock) {
          throw new SSRFError(ssrfProxyBlock.reason);
        }
        if (navErr?.name === 'TimeoutError' || /timeout/i.test(navErr?.message || '')) {
          throw new JobTimeoutError(
            `Navigation timed out after ${input.pageTimeoutMs}ms for ${input.targetUrl}`,
            'PAGE_NAVIGATION_TIMEOUT'
          );
        }
        if (pageCrashed || browserCrashed) {
          throw new CategorizedJobError(
            'Isolated browser context crashed while loading target page',
            'BROWSER_CRASH',
            'TRANSIENT',
            true,
            502
          );
        }
        if (/ERR_NAME_NOT_RESOLVED/i.test(navErr?.message || '')) {
          throw new CategorizedJobError(
            `Domain could not be resolved: ${input.targetUrl}`,
            'DNS_NXDOMAIN',
            'PERMANENT',
            false,
            400
          );
        }
        throw new CategorizedJobError(
          `Failed to load target page: ${navErr?.message || 'navigation error'}`,
          'NETWORK_ERROR',
          'TRANSIENT',
          true,
          502
        );
      }

      if (navigationSsrfError) {
        throw navigationSsrfError;
      }

      const ssrfRedirectBlock = proxy
        .getStats()
        .blockedAttempts.find(
          (b) =>
            b.code === 'SSRF_REDIRECT_BLOCKED' ||
            b.code === 'SSRF_VIOLATION' ||
            b.code === 'SSRF_SOCKET_VIOLATION'
        );
      if (ssrfRedirectBlock && (!response || response.status() === 403)) {
        throw new SSRFError(ssrfRedirectBlock.reason);
      }

      const httpStatus = response ? response.status() : 200;
      const finalUrl = sanitizePublicUrl(page.url() || input.targetUrl) || input.targetUrl;

      // Validate final landed URL in case client-side JS changed location
      try {
        validateUrlPolicySyntax(finalUrl, {
          blockedInternalHosts: this.options.blockedInternalHosts,
          allowTestLoopbackPorts: this.options.allowTestLoopbackPorts,
        });
      } catch (err) {
        if (err instanceof SSRFError) throw err;
        throw new SSRFError(err instanceof Error ? err.message : 'Blocked final destination');
      }

      if (httpStatus === 404 || httpStatus === 410) {
        throw new CategorizedJobError(
          `Target page returned HTTP ${httpStatus} (inaccessible or not found)`,
          `HTTP_${httpStatus}`,
          'PERMANENT',
          false,
          httpStatus
        );
      }
      if (httpStatus === 429 || (httpStatus >= 500 && httpStatus <= 599)) {
        throw new CategorizedJobError(
          `Target server returned transient HTTP ${httpStatus}`,
          httpStatus === 429 ? 'AI_RATE_LIMIT' : 'UPSTREAM_5XX',
          'TRANSIENT',
          true,
          httpStatus
        );
      }

      // Brief network settle without failing if background analytics stay open
      await page.waitForLoadState('networkidle', { timeout: Math.min(1500, input.pageTimeoutMs) }).catch(() => {});

      const evalTimeoutMs = this.options.evalTimeoutMs ?? 10_000;
      const rawExtraction = await Promise.race([
        page.evaluate(browserEvaluateDomScript, {
          maxDepth: 15,
          maxNodes: 3000,
          maxTextChars: 50_000,
        }),
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new JobTimeoutError('DOM evaluation timed out', 'STAGE_TIMEOUT')),
            evalTimeoutMs
          )
        ),
      ]);

      const sanitized: SanitizedBrowserExtraction = sanitizeExtractedPageData(
        finalUrl,
        rawExtraction
      );

      // Step 9: Passive detection of auth walls, HTTP 403/401, or CAPTCHAs (NEVER bypass)
      const accessCheck = detectAccessRestrictionOrCaptcha({
        httpStatus,
        finalUrl: sanitized.finalUrl,
        pageTitle: sanitized.pageTitle,
        bodyTextSnippet: sanitized.bodyTextSnippet,
        hasPasswordInput: sanitized.hasPasswordInput,
        hasCaptchaWidget: sanitized.hasCaptchaWidget,
      });

      if (accessCheck.blocked && accessCheck.reasonCode) {
        throw new CategorizedJobError(
          accessCheck.message || 'Page is protected by access control or CAPTCHA',
          accessCheck.reasonCode,
          'PERMANENT',
          false,
          httpStatus === 401 ? 401 : 403
        );
      }

      // Step 6: Capture viewport (& optional bounded full-page) screenshots + responsive layout metrics
      const urlSlug = crypto.createHash('sha1').update(sanitized.finalUrl).digest('hex').slice(0, 10);
      const screenshots: RecordScreenshotInput[] = [];
      const responsiveLayouts: RawResponsiveViewportSnapshot[] = [];

      for (let i = 0; i < input.viewports.length; i++) {
        if (input.signal.aborted) {
          throw new JobCancelledError('Aborted during screenshot capture');
        }
        const vp = input.viewports[i];
        const vpSpec = VIEWPORT_MAP[vp];
        await page.setViewportSize({ width: vpSpec.width, height: vpSpec.height });

        const vpSnapshot = await page
          .evaluate(browserEvaluateResponsiveSnapshotScript, vp)
          .catch(() => null);
        if (vpSnapshot) {
          responsiveLayouts.push(vpSnapshot);
        }

        const pngBuffer = await page.screenshot({
          type: 'png',
          fullPage: false,
          timeout: Math.min(15_000, input.pageTimeoutMs),
        });

        const storageKey = `${input.userId}/${input.jobId}/${urlSlug}-${vp}.png`;
        await this.storage.upload(storageKey, pngBuffer, 'image/png');

        screenshots.push({
          viewportType: vpSpec.dbType,
          width: vpSpec.width,
          height: vpSpec.height,
          storageKey,
          fileHash: sha256Hex(pngBuffer),
          fileSizeBytes: pngBuffer.byteLength,
          mimeType: 'image/png',
        });

        // Bounded full-page archival screenshot (desktop only, max height capped)
        if (
          this.options.captureFullPage &&
          vp === 'desktop' &&
          sanitized.scrollHeight > vpSpec.height &&
          sanitized.scrollHeight <= MAX_FULL_PAGE_HEIGHT_PX
        ) {
          const fullPng = await page.screenshot({
            type: 'png',
            fullPage: true,
            timeout: Math.min(15_000, input.pageTimeoutMs),
          });
          await this.storage.upload(
            `${input.userId}/${input.jobId}/${urlSlug}-desktop-full.png`,
            fullPng,
            'image/png'
          );
        }

        if (input.onViewportCaptured) {
          await input.onViewportCaptured(vp, i + 1, input.viewports.length);
        }
      }

      // Check worker RSS memory limit
      const maxMemMb = this.options.maxMemoryMb ?? 768;
      const rssMb = Math.round(process.memoryUsage().rss / (1024 * 1024));
      if (rssMb > maxMemMb) {
        log.warn('Worker memory threshold approached during inspection', {
          jobId: input.jobId,
          rssMb,
          maxMemoryMb: maxMemMb,
        });
      }

      // Run strictly safe read-only interaction probes after screenshots are captured
      const probedInteractions = await probePlaywrightSafeInteractions(page);

      const structuredEvidence = buildPageExtractedEvidence({
        pageUrl: sanitized.finalUrl,
        sanitized,
        responsiveLayouts,
        probedInteractions,
      });

      // Offload DOM snapshot + structured evidence JSON to object storage
      const domSnapshotKey = `${input.userId}/${input.jobId}/dom-snapshot-${urlSlug}.json`;
      await this.storage.upload(
        domSnapshotKey,
        Buffer.from(
          JSON.stringify({
            pageUrl: sanitized.finalUrl,
            pageTitle: sanitized.pageTitle,
            metaTags: sanitized.meta,
            domOutline: sanitized.domOutline,
            domNodeCount: sanitized.domNodeCount,
            structuredEvidence,
          }),
          'utf8'
        ),
        'application/json'
      );

      // Step 8: Filter permitted same-domain navigation links
      const discoveredLinks: string[] = [];
      for (const candidate of sanitized.links) {
        try {
          if (DISALLOWED_LINK_PATH_PATTERNS.test(candidate)) continue;
          const domain = normalizeDomainFromUrl(candidate);
          if (domain !== input.normalizedDomain) continue;
          validateUrlPolicySyntax(candidate, {
            blockedInternalHosts: this.options.blockedInternalHosts,
            allowTestLoopbackPorts: this.options.allowTestLoopbackPorts,
          });
          discoveredLinks.push(normalizePageUrl(candidate));
        } catch {
          // Ignore disallowed or non-public links
        }
      }

      const proxyStats = proxy.getStats();

      return {
        httpStatus,
        discoveredLinks: Array.from(new Set(discoveredLinks)),
        linkCandidates: sanitized.linkCandidates,
        dynamicSignals: sanitized.dynamicSignals,
        blockedEgressAttempts: proxyStats.blockedAttempts,
        bytesDownloaded: proxyStats.bytesDownloaded,
        evidence: {
          pageUrl: sanitized.finalUrl,
          pageTitle: sanitized.pageTitle,
          metaTags: sanitized.meta,
          domStructure: sanitized.domOutline,
          computedTypography: sanitized.typography,
          computedColors: sanitized.colors,
          computedSpacing: sanitized.spacing,
          detectedComponents: sanitized.detectedComponents,
          domNodeCount: sanitized.domNodeCount,
          domSnapshotStorageKey: domSnapshotKey,
          screenshots,
          structuredEvidence,
        },
      };
    } finally {
      input.signal.removeEventListener('abort', onAbort);
      if (context) {
        await context.close().catch(() => {});
      }
      if (browser) {
        await browser.close().catch(() => {});
      }
      await proxy.stop().catch(() => {});
      await fs.rm(ephemeralHome, { recursive: true, force: true }).catch(() => {});
    }
  }
}
