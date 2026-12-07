import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import type { RecordPageEvidenceInput, RecordScreenshotInput } from '@/lib/db/types';
import type { StorageService } from '@/lib/supabase/storage';
import { LocalStorageService } from '@/lib/storage';
import { normalizeDomainFromUrl, normalizePageUrl, sha256Hex } from '@/lib/db/state-machine';
import { SSRFError } from '@/lib/errors';
import { CategorizedJobError, JobCancelledError, JobTimeoutError } from '@/lib/jobs/errors';
import { resolveAndPinDestination, validateUrlPolicySyntax } from '@/lib/jobs/ssrf';
import { SsrfEgressProxy } from './egress-proxy';
import {
  sanitizeExtractedPageData,
  type RawBrowserExtraction,
  type RawResponsiveViewportSnapshot,
} from './extractor';
import {
  buildPageExtractedEvidence,
  type ProbedInteractionResult,
} from './evidence-extractor';
import { detectAccessRestrictionOrCaptcha, sanitizePublicUrl } from './sanitizer';
import {
  buildHardenedChromiumArgs,
  buildIsolatedBrowserProcessEnv,
  resolveChromiumExecutablePath,
} from './worker-isolation';
import {
  PlaywrightSiteInspector,
  type PageInspectionInput,
  type PageInspectionOutput,
  type PlaywrightInspectorOptions,
} from './playwright-inspector';

const DISALLOWED_LINK_PATH_PATTERNS = /\/(?:logout|log-out|signout|sign-out|delete-account)(?:$|[/?#])|\.(?:pdf|zip|exe|dmg|tar|gz|iso|mp4|mov)$/i;

export interface IsolatedSubprocessResult extends PageInspectionOutput {
  sandboxEnvKeys: string[];
}

/**
 * Runs a single page inspection inside an OS-isolated child Node process
 * (`worker/browser-worker-child.mjs`) with zero inherited app secrets,
 * forcing all Chromium traffic through the parent-controlled `SsrfEgressProxy`.
 */
export async function runIsolatedChildBrowserInspection(
  input: PageInspectionInput,
  options: PlaywrightInspectorOptions = {}
): Promise<IsolatedSubprocessResult> {
  if (input.signal.aborted) {
    throw input.signal.reason instanceof Error
      ? input.signal.reason
      : new JobCancelledError('Inspection aborted before launching isolated browser worker');
  }

  // Step 2 & 3: Pre-flight syntax, credential, scheme, port & DNS/IP pin check
  await resolveAndPinDestination(input.targetUrl, {
    resolveDns: options.resolveDns,
    dnsLookup: options.dnsLookup,
    blockedInternalHosts: options.blockedInternalHosts,
    allowTestLoopbackPorts: options.allowTestLoopbackPorts,
    timeoutMs: Math.min(3000, input.pageTimeoutMs),
  });

  const storage: StorageService = options.storage ?? new LocalStorageService();
  const ephemeralHome = await fs.mkdtemp(path.join(os.tmpdir(), 'rebuildiq-sandbox-home-'));
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rebuildiq-sandbox-out-'));

  const proxy = new SsrfEgressProxy({
    resolveDns: options.resolveDns,
    dnsLookup: options.dnsLookup,
    blockedInternalHosts: options.blockedInternalHosts,
    allowTestLoopbackPorts: options.allowTestLoopbackPorts,
    maxRequestBytes: options.maxRequestBytes ?? 10 * 1024 * 1024,
    maxJobBytes: options.maxJobBytes ?? 25 * 1024 * 1024,
    connectTimeoutMs: input.pageTimeoutMs,
  });

  const entryScript = path.resolve(process.cwd(), 'worker/browser-worker-child.mjs');

  try {
    const proxyUrl = await proxy.start();
    const executablePath = options.executablePath ?? resolveChromiumExecutablePath();
    const chromiumArgs = [
      ...buildHardenedChromiumArgs(),
      '--proxy-bypass-list=<-loopback>',
    ];

    // Spawn dedicated zero-secret worker process
    const sanitizedEnv = buildIsolatedBrowserProcessEnv(ephemeralHome);
    const child = spawn(process.execPath, [entryScript], {
      cwd: outputDir,
      env: sanitizedEnv as unknown as NodeJS.ProcessEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const onAbort = () => {
      if (!child.killed) {
        child.kill('SIGKILL');
      }
    };
    input.signal.addEventListener('abort', onAbort, { once: true });

    let stdoutData = '';
    let stderrData = '';
    child.stdout.on('data', (chunk) => {
      stdoutData += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderrData += chunk.toString('utf8');
    });

    child.stdin.write(
      JSON.stringify({
        targetUrl: input.targetUrl,
        viewports: input.viewports,
        pageTimeoutMs: input.pageTimeoutMs,
        evalTimeoutMs: options.evalTimeoutMs ?? 10_000,
        captureFullPage: options.captureFullPage ?? false,
        proxyUrl,
        outputDir,
        executablePath,
        chromiumArgs,
      })
    );
    child.stdin.end();

    const exitCode = await new Promise<number | null>((resolve, reject) => {
      const hardTimer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(
          new JobTimeoutError(
            `Isolated browser worker exceeded ${input.pageTimeoutMs + 10_000}ms deadline`,
            'PAGE_NAVIGATION_TIMEOUT'
          )
        );
      }, input.pageTimeoutMs + 10_000);

      child.once('error', (err) => {
        clearTimeout(hardTimer);
        reject(err);
      });

      child.once('exit', (code) => {
        clearTimeout(hardTimer);
        resolve(code);
      });
    }).finally(() => {
      input.signal.removeEventListener('abort', onAbort);
    });

    if (input.signal.aborted) {
      throw input.signal.reason instanceof Error
        ? input.signal.reason
        : new JobCancelledError('Inspection aborted');
    }

    const proxyStats = proxy.getStats();
    const ssrfProxyBlock = proxyStats.blockedAttempts.find(
      (b) =>
        b.code === 'SSRF_VIOLATION' ||
        b.code === 'SSRF_REDIRECT_BLOCKED' ||
        b.code === 'SSRF_SOCKET_VIOLATION'
    );

    let childResult: any = null;
    try {
      childResult = JSON.parse(stdoutData.trim());
    } catch {
      if (ssrfProxyBlock) {
        throw new SSRFError(ssrfProxyBlock.reason);
      }
      throw new CategorizedJobError(
        `Isolated browser worker exited unexpectedly (code=${exitCode}): ${stderrData.slice(0, 300)}`,
        'BROWSER_CRASH',
        'TRANSIENT',
        true,
        502
      );
    }

    if (!childResult.ok) {
      if (ssrfProxyBlock) {
        throw new SSRFError(ssrfProxyBlock.reason);
      }
      const code = childResult.errorCode || 'SANDBOX_ERROR';
      const msg = childResult.errorMessage || 'Isolated browser inspection failed';
      if (code === 'PAGE_NAVIGATION_TIMEOUT') {
        throw new JobTimeoutError(msg, code);
      }
      if (code === 'DNS_NXDOMAIN') {
        throw new CategorizedJobError(msg, 'DNS_NXDOMAIN', 'PERMANENT', false, 400);
      }
      if (code === 'BROWSER_CRASH') {
        throw new CategorizedJobError(msg, 'BROWSER_CRASH', 'TRANSIENT', true, 502);
      }
      throw new CategorizedJobError(msg, 'NETWORK_ERROR', 'TRANSIENT', true, 502);
    }

    if (ssrfProxyBlock && childResult.httpStatus === 403) {
      throw new SSRFError(ssrfProxyBlock.reason);
    }

    const httpStatus: number = childResult.httpStatus ?? 200;
    const finalUrl = sanitizePublicUrl(childResult.finalUrl || input.targetUrl) || input.targetUrl;

    try {
      validateUrlPolicySyntax(finalUrl, {
        blockedInternalHosts: options.blockedInternalHosts,
        allowTestLoopbackPorts: options.allowTestLoopbackPorts,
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

    const sanitized = sanitizeExtractedPageData(
      finalUrl,
      childResult.rawExtraction as RawBrowserExtraction
    );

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

    const urlSlug = crypto.createHash('sha1').update(sanitized.finalUrl).digest('hex').slice(0, 10);
    const screenshots: RecordScreenshotInput[] = [];

    for (let i = 0; i < (childResult.screenshots ?? []).length; i++) {
      const shotMeta = childResult.screenshots[i];
      const pngBuffer = await fs.readFile(path.join(outputDir, shotMeta.fileName));
      const storageKey = `${input.userId}/${input.jobId}/${shotMeta.fileName}`;
      await storage.upload(storageKey, pngBuffer, 'image/png');
      screenshots.push({
        viewportType: shotMeta.viewportType,
        width: shotMeta.width,
        height: shotMeta.height,
        storageKey,
        fileHash: sha256Hex(pngBuffer),
        fileSizeBytes: pngBuffer.byteLength,
        mimeType: 'image/png',
      });
      if (input.onViewportCaptured) {
        await input.onViewportCaptured(shotMeta.viewport, i + 1, input.viewports.length);
      }
    }

    const structuredEvidence = buildPageExtractedEvidence({
      pageUrl: sanitized.finalUrl,
      sanitized,
      responsiveLayouts: (childResult.responsiveLayouts ?? []) as RawResponsiveViewportSnapshot[],
      probedInteractions: (childResult.probedInteractions ?? []) as ProbedInteractionResult[],
    });

    const domSnapshotKey = `${input.userId}/${input.jobId}/dom-snapshot-${urlSlug}.json`;
    await storage.upload(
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

    const discoveredLinks: string[] = [];
    for (const candidate of sanitized.links) {
      try {
        if (DISALLOWED_LINK_PATH_PATTERNS.test(candidate)) continue;
        const domain = normalizeDomainFromUrl(candidate);
        if (domain !== input.normalizedDomain) continue;
        validateUrlPolicySyntax(candidate, {
          blockedInternalHosts: options.blockedInternalHosts,
          allowTestLoopbackPorts: options.allowTestLoopbackPorts,
        });
        discoveredLinks.push(normalizePageUrl(candidate));
      } catch {
        // Ignore disallowed links
      }
    }

    const evidence: RecordPageEvidenceInput = {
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
    };

    return {
      httpStatus,
      evidence,
      discoveredLinks: Array.from(new Set(discoveredLinks)),
      linkCandidates: sanitized.linkCandidates,
      dynamicSignals: sanitized.dynamicSignals,
      blockedEgressAttempts: proxyStats.blockedAttempts,
      bytesDownloaded: proxyStats.bytesDownloaded,
      sandboxEnvKeys: childResult.sandboxEnvKeys ?? [],
    };
  } finally {
    await proxy.stop().catch(() => {});
    await fs.rm(ephemeralHome, { recursive: true, force: true }).catch(() => {});
    await fs.rm(outputDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Helper to execute inspection either in the isolated zero-secret child worker
 * or via in-process PlaywrightSiteInspector (both use zero-secret Chromium env & SsrfEgressProxy).
 */
export async function executePlaywrightInspection(
  input: PageInspectionInput,
  options: PlaywrightInspectorOptions & { useIsolatedSubprocess?: boolean } = {}
): Promise<PageInspectionOutput> {
  if (options.useIsolatedSubprocess) {
    return runIsolatedChildBrowserInspection(input, options);
  }
  const inspector = new PlaywrightSiteInspector(options);
  return inspector.inspectSinglePage(input);
}
