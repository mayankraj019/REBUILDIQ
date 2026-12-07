import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PrismaAnalysisRepository, normalizePageUrl } from '@/lib/db';
import {
  PlaywrightInspectionBackend,
  classifyAndFilterCandidateLinks,
  resolveChromiumExecutablePath,
  type DiscoveryCoverageSummary,
} from '@/lib/inspection';
import {
  AnalysisJobProcessor,
  DefaultAnalysisBackend,
  DurableDatabaseJobQueue,
  JobOrchestrator,
  WorkerRunner,
  orchestrationMetrics,
  type ExecutionContext,
  type JobExecutionBackend,
} from '@/lib/jobs';
import { LocalStorageService } from '@/lib/storage';

const CHROMIUM_EXECUTABLE = resolveChromiumExecutablePath();
const describeWithBrowser = CHROMIUM_EXECUTABLE ? describe : describe.skip;

function startHttpServer(
  handler: http.RequestListener
): Promise<{ server: http.Server; port: number; baseUrl: string }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve({
        server,
        port: addr.port,
        baseUrl: `http://127.0.0.1:${addr.port}`,
      });
    });
  });
}

function closeHttpServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

function renderHtmlPage(params: {
  title: string;
  description?: string;
  heading: string;
  navLinks?: Array<{ href: string; label: string }>;
  bodyHtml?: string;
  footerLinks?: Array<{ href: string; label: string }>;
  includeNextData?: boolean;
}) {
  const navHtml = (params.navLinks ?? [])
    .map((l) => `<a href="${l.href}">${l.label}</a>`)
    .join(' ');
  const footerHtml = (params.footerLinks ?? [])
    .map((l) => `<a href="${l.href}">${l.label}</a>`)
    .join(' ');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="description" content="${params.description ?? params.title}" />
  <title>${params.title}</title>
</head>
<body style="font-family: Inter, system-ui, sans-serif; color: #1b2432; background: #faf8f5;">
  <header>
    <nav aria-label="Primary Navigation">
      ${navHtml}
      <button type="button" data-nav="/app">Launch Console</button>
    </nav>
  </header>
  <main>
    <h1>${params.heading}</h1>
    ${params.bodyHtml ?? '<p>Public inspection fixture content.</p>'}
  </main>
  <footer>
    ${footerHtml || '<a href="/">Home</a>'}
  </footer>
  ${params.includeNextData ? '<script id="__NEXT_DATA__" type="application/json">{}</script>' : ''}
</body>
</html>`;
}

describe('URL Canonicalization & Controlled Link Classification Unit Rules', () => {
  it('normalizes trailing slashes, fragments, default ports, credentials, tracking query params, and query sorting', () => {
    expect(
      normalizePageUrl('https://user:secret@Example.COM:443/pricing/?utm_source=x&b=2&fbclid=abc&a=1#tiers')
    ).toBe('https://example.com/pricing?a=1&b=2');

    expect(
      normalizePageUrl('https://example.com/pricing#overview')
    ).toBe('https://example.com/pricing');

    expect(
      normalizePageUrl('http://example.com:80/?_ga=123&_gl=456')
    ).toBe('http://example.com/');

    expect(
      normalizePageUrl('https://example.com/search?b=2&a=1')
    ).toBe(normalizePageUrl('https://example.com/search?a=1&b=2'));
  });

  it('separates external, blocked, auth, non-html, query-explosion, and prioritizes header navigation links', () => {
    const result = classifyAndFilterCandidateLinks({
      sourceUrl: 'https://example.com/',
      sourceDepth: 0,
      rootNormalizedDomain: 'example.com',
      alreadyKnownUrls: new Set(['https://example.com/']),
      candidates: [
        { href: '/pricing/', text: 'Pricing Copy', inFooter: true },
        { href: '/pricing?utm_campaign=fall#top', text: 'Pricing Nav', inHeaderOrNav: true },
        { href: '/docs', text: 'Documentation', inHeaderOrNav: true },
        { href: '/blog/post-one', text: 'Blog', inFooter: true, rel: 'nofollow' },
        { href: 'https://external-partner.example.org/offer', text: 'Partner' },
        { href: 'mailto:hello@example.com', text: 'Email' },
        { href: 'javascript:alert(1)', text: 'Bad Script' },
        { href: 'http://169.254.169.254/latest/meta-data/', text: 'Cloud Metadata' },
        { href: '/logout', text: 'Sign out' },
        { href: '/assets/brochure.pdf', text: 'PDF Brochure' },
        { href: '/search?k1=1&k2=2&k3=3&k4=4&k5=5&k6=6', text: 'Facet Explosion' },
      ],
    });

    // Duplicate pricing variants collapse to 1 accepted URL (/pricing)
    expect(result.duplicateCollapsedCount).toBe(1);
    expect(result.externalLinksCount).toBe(1);
    expect(result.securityBlockedCount).toBe(3); // mailto:, javascript:, 169.254.169.254

    expect(result.accepted.map((c) => c.normalizedUrl)).toEqual([
      'https://example.com/docs',
      'https://example.com/pricing',
      'https://example.com/blog/post-one',
    ]);

    const skippedReasons = new Map(result.skipped.map((s) => [s.url, s.reason]));
    expect(skippedReasons.get('https://external-partner.example.org/offer')).toBe('EXTERNAL_DOMAIN');
    expect(skippedReasons.get('https://example.com/logout')).toBe('AUTH_OR_ACTION_LINK');
    expect(skippedReasons.get('https://example.com/assets/brochure.pdf')).toBe('NON_HTML_ASSET');
    expect(skippedReasons.get('https://example.com/search?k1=1&k2=2&k3=3&k4=4&k5=5&k6=6')).toBe(
      'QUERY_EXPLOSION_GUARD'
    );
  });
});

describeWithBrowser('Controlled Page-Discovery Pipeline (Playwright + Orchestrator + SSRF Controls)', () => {
  let tempDir: string;
  let storageDir: string;
  let dbPath: string;
  let dbUrl: string;
  let prisma: PrismaClient;
  let repo: PrismaAnalysisRepository;
  let userId: string;

  let publicServer: http.Server;
  let publicBaseUrl: string;
  let publicPort: number;

  let internalSecretServer: http.Server;
  let internalSecretPort: number;
  let internalSecretHits = 0;

  let serverHits: Record<string, number> = {};

  beforeAll(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rebuildiq-discovery-'));
    storageDir = path.join(tempDir, 'storage');
    fs.mkdirSync(storageDir, { recursive: true });
    dbPath = path.join(tempDir, 'discovery.sqlite');
    dbUrl = `file:${dbPath}`;

    const prismaBin = path.resolve(__dirname, '../node_modules/.bin/prisma');
    const schemaPath = path.resolve(__dirname, '../prisma/schema.prisma');
    execFileSync(prismaBin, ['migrate', 'deploy', '--schema', schemaPath], {
      cwd: path.resolve(__dirname, '..'),
      env: { ...process.env, DATABASE_URL: dbUrl },
      stdio: 'pipe',
    });

    prisma = new PrismaClient({ datasources: { db: { url: dbUrl } } });
    await prisma.$connect();
    await prisma.$executeRawUnsafe('PRAGMA foreign_keys = ON;');
    repo = new PrismaAnalysisRepository(prisma);

    const user = await prisma.user.create({
      data: {
        email: 'discovery-tester@rebuildiq.test',
        passwordHash: 'hash-discovery',
        name: 'Discovery Tester',
      },
    });
    userId = user.id;

    // 1. Forbidden internal service server (NEVER allowlisted in allowTestLoopbackPorts)
    const internalStarted = await startHttpServer((req, res) => {
      internalSecretHits += 1;
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(`SECRET_INTERNAL_RESPONSE path=${req.url}`);
    });
    internalSecretServer = internalStarted.server;
    internalSecretPort = internalStarted.port;

    // 2. Simulated multi-page public site
    const publicStarted = await startHttpServer((req, res) => {
      const reqUrl = req.url || '/';
      const pathname = reqUrl.split('?')[0];
      serverHits[pathname] = (serverHits[pathname] ?? 0) + 1;

      if (pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          renderHtmlPage({
            title: 'Acme RebuildIQ Home',
            description: 'Controlled multi-page test homepage',
            heading: 'Modern Design Inspection',
            includeNextData: true,
            navLinks: [
              { href: '/pricing', label: 'Pricing' },
              { href: '/pricing/', label: 'Pricing Slash' },
              { href: '/pricing#tiers', label: 'Pricing Hash' },
              { href: '/pricing?utm_source=test&ref_src=nav', label: 'Pricing Tracked' },
              { href: '/docs', label: 'Docs' },
              { href: '/alias-pricing', label: 'Alias Pricing' },
              { href: '/missing', label: 'Broken Route' },
              { href: '/captcha', label: 'Captcha Gate' },
              { href: '/search?b=2&a=1', label: 'Search Sorted B' },
              { href: '/search?a=1&b=2', label: 'Search Sorted A' },
              { href: '/logout', label: 'Logout' },
              { href: 'https://external-partner.example.org/promo', label: 'External Partner' },
              { href: 'mailto:security@example.com', label: 'Mail Link' },
              { href: 'javascript:alert(1)', label: 'JS Scheme' },
              { href: 'http://169.254.169.254/latest/meta-data/', label: 'Metadata SSRF' },
              { href: '#/dashboard', label: 'Hash Route' },
            ],
            bodyHtml:
              '<section class="hero"><h2>Hero Section</h2><div class="grid" style="display:grid;grid-template-columns:1fr 1fr;"><div>Feature 1</div><div>Feature 2</div></div></section>',
            footerLinks: [
              { href: '/pricing', label: 'Plans' },
              { href: '/docs', label: 'Documentation' },
            ],
          })
        );
        return;
      }

      if (pathname === '/pricing') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          renderHtmlPage({
            title: 'Pricing Plans - Acme',
            description: 'Compare starter and pro tiers',
            heading: 'Transparent Pricing',
            navLinks: [
              { href: '/', label: 'Home' },
              { href: '/docs', label: 'Docs' },
            ],
            bodyHtml:
              '<section><div class="grid" style="display:grid;grid-template-columns:1fr 1fr 1fr;"><div>Starter $0</div><div>Pro $29</div><div>Enterprise</div></div></section>',
          })
        );
        return;
      }

      if (pathname === '/docs') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          renderHtmlPage({
            title: 'Documentation Hub - Acme',
            description: 'Developer documentation',
            heading: 'Documentation',
            navLinks: [
              { href: '/', label: 'Home' },
              { href: '/docs/api', label: 'API Reference' },
            ],
            bodyHtml:
              '<aside>Sidebar TOC</aside><article><h2>Getting Started</h2><p>Read the <a href="/docs/api">API v1 Docs</a>.</p></article>',
          })
        );
        return;
      }

      if (pathname === '/docs/api') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          renderHtmlPage({
            title: 'API Reference v1 - Acme',
            description: 'Endpoints and schema',
            heading: 'API Endpoints',
            navLinks: [{ href: '/', label: 'Home' }],
            bodyHtml:
              '<aside>API Nav</aside><article><h2>Endpoints</h2><p>Upgrade notes at <a href="/docs/api/v2">API v2 Preview</a>.</p></article>',
          })
        );
        return;
      }

      if (pathname === '/docs/api/v2') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          renderHtmlPage({
            title: 'API v2 Preview',
            heading: 'Depth 3 Route',
          })
        );
        return;
      }

      if (pathname === '/search') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          renderHtmlPage({
            title: 'Search Results - Acme',
            heading: 'Query Results',
            navLinks: [{ href: '/', label: 'Home' }],
          })
        );
        return;
      }

      if (pathname === '/alias-pricing') {
        res.writeHead(302, { Location: `${publicBaseUrl}/pricing` });
        res.end();
        return;
      }

      if (pathname === '/redirect-ssrf') {
        res.writeHead(302, {
          Location: `http://127.0.0.1:${internalSecretPort}/internal-secret`,
        });
        res.end();
        return;
      }

      if (pathname === '/missing') {
        res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<html><title>404 Not Found</title><body><h1>Not Found</h1></body></html>');
        return;
      }

      if (pathname === '/captcha') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          '<html><title>Security Check</title><body><h1>Verify you are human</h1><div class="g-recaptcha"></div></body></html>'
        );
        return;
      }

      if (pathname === '/overflow-hub') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          renderHtmlPage({
            title: 'Overflow Hub',
            heading: 'Many Same-Site Routes',
            navLinks: [
              { href: '/sub-1', label: 'Sub 1' },
              { href: '/sub-2', label: 'Sub 2' },
              { href: '/sub-3', label: 'Sub 3' },
              { href: '/sub-4', label: 'Sub 4' },
              { href: '/sub-5', label: 'Sub 5' },
              { href: '/search?k1=1&k2=2&k3=3&k4=4&k5=5&k6=6', label: 'Too Many Params' },
            ],
          })
        );
        return;
      }

      if (pathname.startsWith('/sub-')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          renderHtmlPage({
            title: `Page ${pathname}`,
            heading: `Subpage ${pathname}`,
          })
        );
        return;
      }

      if (pathname === '/ssrf-trap') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          renderHtmlPage({
            title: 'SSRF Redirect Trap',
            heading: 'Contains redirect to internal service',
            navLinks: [{ href: '/redirect-ssrf', label: 'Internal Hop' }],
          })
        );
        return;
      }

      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
    });
    publicServer = publicStarted.server;
    publicPort = publicStarted.port;
    publicBaseUrl = publicStarted.baseUrl;
  }, 30_000);

  beforeEach(async () => {
    await prisma.analysisJob.deleteMany({});
    orchestrationMetrics.reset();
    serverHits = {};
    internalSecretHits = 0;
  });

  afterAll(async () => {
    await Promise.all([
      publicServer ? closeHttpServer(publicServer) : Promise.resolve(),
      internalSecretServer ? closeHttpServer(internalSecretServer) : Promise.resolve(),
    ]);
    if (prisma) {
      await prisma.$disconnect();
    }
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('discovers same-site routes cleanly, deduplicates variants & redirects, records failed/deep pages, detects recurring components, and preserves partial coverage limits', async () => {
    const ssrfOptions = {
      resolveDns: false,
      allowTestLoopbackPorts: [publicPort],
    };
    const limits = {
      maxCrawlDepth: 3,
      maxPagesPerJob: 10,
      minTimeoutMs: 5_000,
      maxTimeoutMs: 150_000,
      defaultTimeoutMs: 120_000,
      pageTimeoutMs: 25_000,
    };

    const queue = new DurableDatabaseJobQueue(repo);
    const orchestrator = new JobOrchestrator(repo, queue, { ssrfOptions, limits });

    const submitted = await orchestrator.submitJob({
      userId,
      targetUrl: `${publicBaseUrl}/#home`,
      crawlDepth: 3,
      viewports: ['desktop'],
      timeoutMs: 120_000,
    });

    const storage = new LocalStorageService(storageDir);
    const backend = new PlaywrightInspectionBackend({
      storage,
      useIsolatedSubprocess: true,
      executablePath: CHROMIUM_EXECUTABLE ?? undefined,
      ...ssrfOptions,
    });

    const processor = new AnalysisJobProcessor(repo, backend, {
      leaseDurationMs: 60_000,
      stageTimeoutMs: 45_000,
      limits,
    });
    const worker = new WorkerRunner(repo, queue, processor, {
      workerId: 'worker-discovery-e2e',
      concurrency: 1,
      leaseDurationMs: 60_000,
    });

    const outcomes = await worker.runAvailableCycle();
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0].outcome).toBe('COMPLETED');

    const finalJob = await prisma.analysisJob.findUnique({
      where: { id: submitted.job.id },
      include: {
        discoveredPages: { orderBy: [{ depth: 'asc' }, { discoveredAt: 'asc' }] },
        pageEvidence: true,
        analysisResult: true,
      },
    });

    expect(finalJob).not.toBeNull();
    expect(finalJob?.status).toBe('COMPLETED');

    // Verify /pricing hit once directly + at most once via /alias-pricing redirect,
    // while canonical dedupe + post-redirect check stores only ONE PageEvidence row for /pricing
    expect(serverHits['/pricing']).toBeLessThanOrEqual(2);
    expect(
      finalJob!.pageEvidence.filter((e) => e.pageUrl === `${publicBaseUrl}/pricing`)
    ).toHaveLength(1);
    // Verify /docs/api/v2 (depth 3) and /logout were NEVER requested from the HTTP server
    expect(serverHits['/docs/api/v2'] ?? 0).toBe(0);
    expect(serverHits['/logout'] ?? 0).toBe(0);
    expect(internalSecretHits).toBe(0);

    // Every captured PageEvidence row links back to its DiscoveredPage row
    expect(finalJob!.pageEvidence.length).toBeGreaterThanOrEqual(4);
    for (const ev of finalJob!.pageEvidence) {
      expect(ev.discoveredPageId).toBeTruthy();
    }

    const discoveredByNorm = new Map(
      finalJob!.discoveredPages.map((dp) => [dp.normalizedUrl, dp])
    );
    expect(discoveredByNorm.get(`${publicBaseUrl}/`)?.status).toBe('COMPLETED');
    expect(discoveredByNorm.get(`${publicBaseUrl}/pricing`)?.status).toBe('COMPLETED');
    expect(discoveredByNorm.get(`${publicBaseUrl}/docs`)?.status).toBe('COMPLETED');
    expect(discoveredByNorm.get(`${publicBaseUrl}/docs/api`)?.status).toBe('COMPLETED');
    expect(discoveredByNorm.get(`${publicBaseUrl}/search?a=1&b=2`)?.status).toBe('COMPLETED');

    // Inaccessible / CAPTCHA pages failed individually without crashing accessible page evidence
    expect(discoveredByNorm.get(`${publicBaseUrl}/missing`)?.status).toBe('FAILED');
    expect(discoveredByNorm.get(`${publicBaseUrl}/missing`)?.httpStatus).toBe(404);
    expect(discoveredByNorm.get(`${publicBaseUrl}/captcha`)?.status).toBe('FAILED');

    // Redirect back to already-visited /pricing was skipped cleanly
    expect(discoveredByNorm.get(`${publicBaseUrl}/alias-pricing`)?.status).toBe('SKIPPED');
    expect(discoveredByNorm.get(`${publicBaseUrl}/alias-pricing`)?.errorCode).toBe(
      'DUPLICATE_REDIRECT_TARGET'
    );

    // Depth-3 route (/docs/api/v2) was discovered & skipped because depth 3 >= crawlDepth 3
    expect(discoveredByNorm.get(`${publicBaseUrl}/docs/api/v2`)?.status).toBe('SKIPPED');
    expect(discoveredByNorm.get(`${publicBaseUrl}/docs/api/v2`)?.errorCode).toBe(
      'MAX_DEPTH_REACHED'
    );

    // Structured coverage report & non-exhaustive guarantees in analysis_results.evidence_coverage
    const coverage = JSON.parse(finalJob!.analysisResult!.evidenceCoverage) as DiscoveryCoverageSummary;
    expect(coverage.coverageMode).toBe('PARTIAL_CONTROLLED');
    expect(coverage.isExhaustive).toBe(false);
    expect(coverage.crawlDepthLimit).toBe(3);
    expect(coverage.maxPagesLimit).toBe(10);
    expect(coverage.duplicateLinksCollapsedCount).toBeGreaterThanOrEqual(4);
    expect(coverage.externalLinksIgnoredCount).toBeGreaterThanOrEqual(1);
    expect(coverage.securityBlockedCount).toBeGreaterThanOrEqual(3); // mailto, js, metadata SSRF
    expect(coverage.dynamicNavigationDetected).toBe(true);
    expect(coverage.frameworkHint).toBe('Next.js');
    expect(coverage.limitsHit).toContain('MAX_DEPTH_REACHED');
    expect(coverage.limitations.some((l) => /full-site exhaustiveness is not claimed/i.test(l))).toBe(true);

    // Common layouts and shared recurring shell components identified across pages
    expect(coverage.layoutSummary.commonLayouts.length).toBeGreaterThanOrEqual(1);
    const sharedNav = coverage.layoutSummary.recurringComponents.find(
      (c) => c.component === 'HeaderNav'
    );
    expect(sharedNav?.pageCount).toBeGreaterThanOrEqual(3);
    expect(sharedNav?.sharedShell).toBe(true);
  }, 120_000);

  it('enforces maxPagesPerJob cap and query-explosion guard without losing captured routes', async () => {
    const ssrfOptions = {
      resolveDns: false,
      allowTestLoopbackPorts: [publicPort],
    };
    const limits = {
      maxCrawlDepth: 2,
      maxPagesPerJob: 3,
      minTimeoutMs: 5_000,
      maxTimeoutMs: 90_000,
      defaultTimeoutMs: 60_000,
      pageTimeoutMs: 25_000,
    };

    const queue = new DurableDatabaseJobQueue(repo);
    const orchestrator = new JobOrchestrator(repo, queue, { ssrfOptions, limits });
    const submitted = await orchestrator.submitJob({
      userId,
      targetUrl: `${publicBaseUrl}/overflow-hub`,
      crawlDepth: 2,
      viewports: ['desktop'],
      timeoutMs: 60_000,
    });

    const backend = new PlaywrightInspectionBackend({
      storage: new LocalStorageService(storageDir),
      useIsolatedSubprocess: true,
      executablePath: CHROMIUM_EXECUTABLE ?? undefined,
      ...ssrfOptions,
    });
    const processor = new AnalysisJobProcessor(repo, backend, { limits });
    const worker = new WorkerRunner(repo, queue, processor, {
      workerId: 'worker-discovery-cap',
      concurrency: 1,
    });

    const outcomes = await worker.runAvailableCycle();
    expect(outcomes[0].outcome).toBe('COMPLETED');

    const job = await prisma.analysisJob.findUnique({
      where: { id: submitted.job.id },
      include: { discoveredPages: true, pageEvidence: true, analysisResult: true },
    });

    expect(job!.pageEvidence.length).toBe(3);
    const coverage = JSON.parse(job!.analysisResult!.evidenceCoverage) as DiscoveryCoverageSummary;
    expect(coverage.inspectedPagesCount).toBe(3);
    expect(coverage.limitsHit).toContain('MAX_PAGES_REACHED');

    const maxPagesSkipped = job!.discoveredPages.filter(
      (dp) => dp.status === 'SKIPPED' && dp.errorCode === 'MAX_PAGES_REACHED'
    );
    const queryGuardSkipped = job!.discoveredPages.filter(
      (dp) => dp.status === 'SKIPPED' && dp.errorCode === 'QUERY_EXPLOSION_GUARD'
    );
    expect(maxPagesSkipped.length).toBeGreaterThanOrEqual(2);
    expect(queryGuardSkipped.length).toBe(1);
  }, 45_000);

  it('blocks redirect-to-internal-service attempts during secondary route discovery via proxy firewall', async () => {
    const ssrfOptions = {
      resolveDns: false,
      allowTestLoopbackPorts: [publicPort],
    };
    const limits = {
      maxCrawlDepth: 2,
      maxPagesPerJob: 4,
      minTimeoutMs: 5_000,
      maxTimeoutMs: 60_000,
      defaultTimeoutMs: 45_000,
      pageTimeoutMs: 20_000,
    };

    const queue = new DurableDatabaseJobQueue(repo);
    const orchestrator = new JobOrchestrator(repo, queue, { ssrfOptions, limits });
    const submitted = await orchestrator.submitJob({
      userId,
      targetUrl: `${publicBaseUrl}/ssrf-trap`,
      crawlDepth: 2,
      viewports: ['desktop'],
      timeoutMs: 45_000,
    });

    const backend = new PlaywrightInspectionBackend({
      storage: new LocalStorageService(storageDir),
      useIsolatedSubprocess: true,
      executablePath: CHROMIUM_EXECUTABLE ?? undefined,
      ...ssrfOptions,
    });
    const processor = new AnalysisJobProcessor(repo, backend, {
      limits,
      retryBaseDelayMs: 10,
      retryMaxDelayMs: 10,
    });
    const worker = new WorkerRunner(repo, queue, processor, {
      workerId: 'worker-discovery-ssrf',
      concurrency: 1,
    });

    const outcomes = await worker.runAvailableCycle();
    expect(outcomes).toHaveLength(1);
    expect(internalSecretHits).toBe(0);

    const trapRow = await prisma.discoveredPage.findUnique({
      where: {
        jobId_normalizedUrl: {
          jobId: submitted.job.id,
          normalizedUrl: `${publicBaseUrl}/redirect-ssrf`,
        },
      },
    });
    expect(trapRow).not.toBeNull();
    expect(trapRow?.status).toBe('FAILED');
  }, 45_000);
});

describe('Discovery Edge Guards (Time Budget & Cross-Domain Redirect Escalation)', () => {
  let tempDir: string;
  let dbUrl: string;
  let prisma: PrismaClient;
  let repo: PrismaAnalysisRepository;
  let userId: string;

  beforeAll(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rebuildiq-discovery-unit-'));
    const dbPath = path.join(tempDir, 'unit.sqlite');
    dbUrl = `file:${dbPath}`;

    const prismaBin = path.resolve(__dirname, '../node_modules/.bin/prisma');
    const schemaPath = path.resolve(__dirname, '../prisma/schema.prisma');
    execFileSync(prismaBin, ['migrate', 'deploy', '--schema', schemaPath], {
      cwd: path.resolve(__dirname, '..'),
      env: { ...process.env, DATABASE_URL: dbUrl },
      stdio: 'pipe',
    });

    prisma = new PrismaClient({ datasources: { db: { url: dbUrl } } });
    await prisma.$connect();
    await prisma.$executeRawUnsafe('PRAGMA foreign_keys = ON;');
    repo = new PrismaAnalysisRepository(prisma);

    const user = await prisma.user.create({
      data: {
        email: 'discovery-edge@rebuildiq.test',
        passwordHash: 'hash-edge',
        name: 'Discovery Edge Tester',
      },
    });
    userId = user.id;
  }, 30_000);

  beforeEach(async () => {
    await prisma.analysisJob.deleteMany({});
  });

  afterAll(async () => {
    if (prisma) {
      await prisma.$disconnect();
    }
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('rejects post-redirect cross-domain escalation without following third-party links', async () => {
    const queue = new DurableDatabaseJobQueue(repo);
    const ssrfOptions = { resolveDns: false };
    const limits = {
      maxCrawlDepth: 2,
      maxPagesPerJob: 5,
      minTimeoutMs: 5_000,
      maxTimeoutMs: 30_000,
      defaultTimeoutMs: 15_000,
      pageTimeoutMs: 10_000,
    };

    const orchestrator = new JobOrchestrator(repo, queue, { ssrfOptions, limits });
    const submitted = await orchestrator.submitJob({
      userId,
      targetUrl: 'https://example.com',
      crawlDepth: 2,
      viewports: ['desktop'],
      timeoutMs: 15_000,
    });

    const innerBackend = new DefaultAnalysisBackend(ssrfOptions);
    const visitedUrls: string[] = [];

    const stubbedBackend: JobExecutionBackend = {
      getSsrfValidationOptions: () => ssrfOptions,
      validateTarget: (ctx) => innerBackend.validateTarget(ctx),
      inspectPage: async (ctx: ExecutionContext, targetUrl: string, depth: number, isEntryPage: boolean) => {
        visitedUrls.push(targetUrl);
        if (isEntryPage) {
          const artifact = await innerBackend.inspectPage(ctx, targetUrl, depth, isEntryPage);
          artifact.linkCandidates = [
            { href: 'https://example.com/offsite-redirect', text: 'Redirect', inHeaderOrNav: true },
          ];
          return artifact;
        }
        if (targetUrl === 'https://example.com/offsite-redirect') {
          const artifact = await innerBackend.inspectPage(ctx, targetUrl, depth, false);
          // Simulate landing on an external third-party site after an HTTP 302 redirect
          artifact.evidence.pageUrl = 'https://evil-external.example.net/landing';
          artifact.linkCandidates = [
            { href: 'https://evil-external.example.net/next-hop', text: 'Never Follow', inHeaderOrNav: true },
          ];
          return artifact;
        }
        return innerBackend.inspectPage(ctx, targetUrl, depth, false);
      },
      synthesizeBlueprint: (ctx, ev, report) =>
        innerBackend.synthesizeBlueprint(ctx, ev, report),
    };

    const processor = new AnalysisJobProcessor(repo, stubbedBackend, {
      limits,
      stageTimeoutMs: 15_000,
    });
    const worker = new WorkerRunner(repo, queue, processor, {
      workerId: 'worker-edge-redirect',
      concurrency: 1,
    });

    const outcomes = await worker.runAvailableCycle();
    expect(outcomes[0].outcome).toBe('COMPLETED');
    expect(visitedUrls).not.toContain('https://evil-external.example.net/next-hop');

    const job = await prisma.analysisJob.findUnique({
      where: { id: submitted.job.id },
      include: { discoveredPages: true, analysisResult: true },
    });

    const byUrl = new Map(job!.discoveredPages.map((d) => [d.normalizedUrl, d]));
    expect(byUrl.get('https://example.com/offsite-redirect')?.status).toBe('SKIPPED');
    expect(byUrl.get('https://example.com/offsite-redirect')?.errorCode).toBe(
      'EXTERNAL_REDIRECT_SKIPPED'
    );

    const coverage = JSON.parse(job!.analysisResult!.evidenceCoverage) as DiscoveryCoverageSummary;
    expect(coverage.externalLinksIgnoredCount).toBeGreaterThanOrEqual(1);
  });

  it('halts secondary route discovery gracefully when remaining job budget enters the synthesis reserve window', async () => {
    const queue = new DurableDatabaseJobQueue(repo);
    const ssrfOptions = { resolveDns: false };
    const limits = {
      maxCrawlDepth: 2,
      maxPagesPerJob: 5,
      minTimeoutMs: 5_000,
      maxTimeoutMs: 10_000,
      defaultTimeoutMs: 10_000,
      pageTimeoutMs: 12_000,
    };

    const orchestrator = new JobOrchestrator(repo, queue, { ssrfOptions, limits });
    const submitted = await orchestrator.submitJob({
      userId,
      targetUrl: 'https://example.com',
      crawlDepth: 2,
      viewports: ['desktop'],
      timeoutMs: 10_000,
    });

    const innerBackend = new DefaultAnalysisBackend(ssrfOptions);
    const visitedUrls: string[] = [];

    const stubbedBackend: JobExecutionBackend = {
      getSsrfValidationOptions: () => ssrfOptions,
      validateTarget: (ctx) => innerBackend.validateTarget(ctx),
      inspectPage: async (ctx: ExecutionContext, targetUrl: string, depth: number, isEntryPage: boolean) => {
        visitedUrls.push(targetUrl);
        if (isEntryPage) {
          // Consume 8.7s of the 10s job budget so remaining time (1.3s) is below the 15% (1.5s) synthesis reserve
          await new Promise((r) => setTimeout(r, 8_700));
          const artifact = await innerBackend.inspectPage(ctx, targetUrl, depth, isEntryPage);
          artifact.linkCandidates = [
            { href: 'https://example.com/slow-second', text: 'Second Page', inHeaderOrNav: true },
          ];
          return artifact;
        }
        return innerBackend.inspectPage(ctx, targetUrl, depth, false);
      },
      synthesizeBlueprint: (ctx, ev, report) =>
        innerBackend.synthesizeBlueprint(ctx, ev, report),
    };

    const processor = new AnalysisJobProcessor(repo, stubbedBackend, {
      limits,
      stageTimeoutMs: 12_000,
    });
    const worker = new WorkerRunner(repo, queue, processor, {
      workerId: 'worker-edge-budget',
      concurrency: 1,
    });

    const outcomes = await worker.runAvailableCycle();
    expect(outcomes[0].outcome).toBe('COMPLETED');
    expect(visitedUrls).not.toContain('https://example.com/slow-second');

    const job = await prisma.analysisJob.findUnique({
      where: { id: submitted.job.id },
      include: { discoveredPages: true, analysisResult: true },
    });

    const byUrl = new Map(job!.discoveredPages.map((d) => [d.normalizedUrl, d]));
    expect(byUrl.get('https://example.com/slow-second')?.status).toBe('SKIPPED');
    expect(byUrl.get('https://example.com/slow-second')?.errorCode).toBe(
      'TIME_BUDGET_REACHED'
    );

    const coverage = JSON.parse(job!.analysisResult!.evidenceCoverage) as DiscoveryCoverageSummary;
    expect(coverage.limitsHit).toContain('TIME_BUDGET_REACHED');
  }, 20_000);
});
