import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PrismaAnalysisRepository } from '@/lib/db';
import {
  PageExtractedEvidenceSchema,
  PlaywrightInspectionBackend,
  SiteExtractedEvidenceSchema,
  resolveChromiumExecutablePath,
} from '@/lib/inspection';
import {
  AnalysisJobProcessor,
  DurableDatabaseJobQueue,
  JobOrchestrator,
  WorkerRunner,
  orchestrationMetrics,
} from '@/lib/jobs';
import { LocalStorageService } from '@/lib/storage';

const CHROMIUM_EXECUTABLE = resolveChromiumExecutablePath();
const describeWithBrowser = CHROMIUM_EXECUTABLE ? describe : describe.skip;

const TINY_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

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
  return new Promise((resolve) => server.close(() => resolve()));
}

function renderKnownLayoutHtml(params: {
  title: string;
  heading: string;
  extraMainHtml: string;
  includeInteractions?: boolean;
}) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="description" content="Known layout test website for evidence extraction" />
  <title>${params.title}</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: Inter, system-ui, sans-serif;
      background-color: #F4EDE0;
      color: #14213D;
      font-size: 16px;
      line-height: 1.5;
    }
    header {
      position: sticky;
      top: 0;
      background-color: #14213D;
      color: #FFFFFF;
      border-bottom: 1px solid #E2DDD5;
      padding: 16px 24px;
    }
    header nav {
      display: flex;
      flex-direction: row;
      justify-content: space-between;
      align-items: center;
      gap: 24px;
      max-width: 1120px;
      margin: 0 auto;
    }
    header nav a {
      color: #FFFFFF;
      text-decoration: none;
      font-size: 14px;
    }
    .mobile-menu-btn {
      display: none;
      background: #FF6B5B;
      color: #FFFFFF;
      border: none;
      border-radius: 6px;
      padding: 8px 12px;
    }
    main {
      max-width: 1120px;
      margin: 0 auto;
      padding: 40px 24px;
    }
    section {
      padding-top: 64px;
      margin-bottom: 32px;
    }
    h1 {
      font-size: 44px;
      font-weight: 700;
      line-height: 1.1;
      margin: 0 0 16px 0;
    }
    h2 {
      font-size: 28px;
      font-weight: 700;
      line-height: 1.2;
    }
    .btn-primary {
      background-color: #FF6B5B;
      color: #FFFFFF;
      border: none;
      border-radius: 8px;
      padding: 12px 20px;
      font-size: 15px;
      cursor: pointer;
    }
    .btn-secondary {
      background-color: transparent;
      color: #14213D;
      border: 1px solid #14213D;
      border-radius: 8px;
      padding: 12px 20px;
      font-size: 15px;
      cursor: pointer;
    }
    .feature-grid {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 24px;
    }
    .feature-card {
      background-color: #FFFFFF;
      border: 1px solid #E2DDD5;
      border-radius: 8px;
      padding: 20px;
    }
    footer {
      background-color: #14213D;
      color: #F4EDE0;
      padding: 40px 24px;
    }
    .footer-grid {
      max-width: 1120px;
      margin: 0 auto;
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 24px;
    }
    @media (max-width: 640px) {
      h1 { font-size: 28px !important; }
      .feature-grid { grid-template-columns: 1fr !important; }
      .footer-grid { grid-template-columns: 1fr !important; }
      .mobile-menu-btn { display: inline-flex !important; }
    }
  </style>
</head>
<body>
  <header>
    <nav aria-label="Main Navigation">
      <div>
        <a href="/">Home</a>
        <a href="/features">Features</a>
      </div>
      <div>
        <input type="search" aria-label="Search site" placeholder="Search..." />
        <button type="button" class="mobile-menu-btn" aria-expanded="false" aria-label="Toggle Menu">Menu</button>
      </div>
    </nav>
  </header>

  <main>
    <section class="hero-band">
      <h1>${params.heading}</h1>
      <p>Structured observable design tokens and semantic component hierarchy.</p>
      <div>
        <button type="button" class="btn-primary">Get Started</button>
        <button type="button" class="btn-secondary">Learn More</button>
      </div>
      <div style="margin-top: 16px;">
        <img src="/logo.png" alt="Acme Brand Diagram" width="120" height="40" loading="eager" />
        <img src="/missing-hero.png" width="240" height="120" />
        <svg width="24" height="24" viewBox="0 0 24 24" aria-label="Spark Icon"><circle cx="12" cy="12" r="10" fill="#FF6B5B" /></svg>
      </div>
    </section>

    <section class="cards-section">
      <h2>Reusable Capabilities</h2>
      <div class="feature-grid">
        <article class="feature-card"><h3>Speed</h3><p>Fast computed extraction.</p></article>
        <article class="feature-card"><h3>Accuracy</h3><p>Exact CSS measurements.</p></article>
        <article class="feature-card"><h3>Provenance</h3><p>Per-element attribution.</p></article>
      </div>
    </section>

    ${params.extraMainHtml}

    ${
      params.includeInteractions
        ? `<section class="interactive-section">
             <h2>Interactive Components</h2>
             <details>
               <summary>How is evidence collected?</summary>
               <p>Only visible computed styles and safe non-mutating DOM signals are extracted.</p>
             </details>
             <div role="tablist" aria-label="View Modes">
               <button type="button" role="tab" aria-selected="true" aria-controls="panel-1" id="tab-1">Overview</button>
               <button type="button" role="tab" aria-selected="false" aria-controls="panel-2" id="tab-2">Tokens</button>
             </div>
             <div id="panel-1" role="tabpanel">Overview content</div>
             <div id="panel-2" role="tabpanel" hidden>Token scale content</div>
             <script>
               document.getElementById('tab-2').addEventListener('click', function () {
                 document.getElementById('tab-1').setAttribute('aria-selected', 'false');
                 document.getElementById('tab-2').setAttribute('aria-selected', 'true');
                 document.getElementById('panel-1').setAttribute('hidden', 'true');
                 document.getElementById('panel-2').removeAttribute('hidden');
               });
             </script>
           </section>`
        : ''
    }
  </main>

  <footer>
    <div class="footer-grid">
      <div><a href="/">Home</a><a href="/features">Features</a></div>
      <div><p>Docs &amp; Support</p></div>
      <div><p>&copy; 2026 Acme UI Systems</p></div>
    </div>
  </footer>
</body>
</html>`;
}

describeWithBrowser('Evidence-Extraction Pipeline (Playwright + Validation + Provenance + Multi-Page Shared Components)', () => {
  let tempDir: string;
  let storageDir: string;
  let dbUrl: string;
  let prisma: PrismaClient;
  let repo: PrismaAnalysisRepository;
  let userId: string;

  let testServer: http.Server;
  let testPort: number;
  let testBaseUrl: string;

  beforeAll(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rebuildiq-evidence-'));
    storageDir = path.join(tempDir, 'storage');
    fs.mkdirSync(storageDir, { recursive: true });
    const dbPath = path.join(tempDir, 'evidence.sqlite');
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
        email: 'evidence-tester@rebuildiq.test',
        passwordHash: 'hash-evidence',
        name: 'Evidence Tester',
      },
    });
    userId = user.id;

    const started = await startHttpServer((req, res) => {
      const pathname = (req.url || '/').split('?')[0];

      if (pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          renderKnownLayoutHtml({
            title: 'Acme Design System Home',
            heading: 'Observable UI Architecture',
            includeInteractions: true,
            extraMainHtml: `
              <section class="newsletter-section">
                <h2>Stay Updated</h2>
                <form method="post" action="/subscribe">
                  <label for="sub-email">Work Email</label>
                  <input id="sub-email" name="email" type="email" placeholder="you@company.com" required value="should-never-be-collected@secret.test" />
                  <button type="submit" class="btn-primary">Join Waitlist</button>
                </form>
              </section>`,
          })
        );
        return;
      }

      if (pathname === '/features') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          renderKnownLayoutHtml({
            title: 'Acme Feature Matrix',
            heading: 'Feature Specifications',
            includeInteractions: false,
            extraMainHtml: `
              <section class="comparison-section">
                <h2>Specification Comparison</h2>
                <table>
                  <thead><tr><th>Metric</th><th>Desktop</th><th>Mobile</th></tr></thead>
                  <tbody><tr><td>Columns</td><td>3</td><td>1</td></tr></tbody>
                </table>
              </section>`,
          })
        );
        return;
      }

      if (pathname === '/logo.png') {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end(TINY_PNG_BYTES);
        return;
      }

      if (pathname === '/minimal') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<html><head><title>Sparse Page</title></head><body><div>Bare text only</div></body></html>');
        return;
      }

      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
    });

    testServer = started.server;
    testPort = started.port;
    testBaseUrl = started.baseUrl;
  }, 30_000);

  beforeEach(async () => {
    await prisma.analysisJob.deleteMany({});
    orchestrationMetrics.reset();
  });

  afterAll(async () => {
    if (testServer) await closeHttpServer(testServer);
    if (prisma) await prisma.$disconnect();
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('extracts colors, typography, spacing, layout widths, grid/flex, controls, media, responsive shifts, safe interactions, and shared cross-page components into a validated schema', async () => {
    const ssrfOptions = {
      resolveDns: false,
      allowTestLoopbackPorts: [testPort],
    };
    const limits = {
      maxCrawlDepth: 2,
      maxPagesPerJob: 4,
      minTimeoutMs: 5_000,
      maxTimeoutMs: 120_000,
      defaultTimeoutMs: 90_000,
      pageTimeoutMs: 25_000,
    };

    const queue = new DurableDatabaseJobQueue(repo);
    const orchestrator = new JobOrchestrator(repo, queue, { ssrfOptions, limits });
    const submitted = await orchestrator.submitJob({
      userId,
      targetUrl: `${testBaseUrl}/`,
      crawlDepth: 2,
      viewports: ['desktop', 'tablet', 'mobile'],
      timeoutMs: 90_000,
    });

    const storage = new LocalStorageService(storageDir);
    const backend = new PlaywrightInspectionBackend({
      storage,
      useIsolatedSubprocess: true,
      executablePath: CHROMIUM_EXECUTABLE ?? undefined,
      ...ssrfOptions,
    });
    const processor = new AnalysisJobProcessor(repo, backend, { limits });
    const worker = new WorkerRunner(repo, queue, processor, {
      workerId: 'worker-evidence-multi',
      concurrency: 1,
    });

    const outcomes = await worker.runAvailableCycle();
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0].outcome).toBe('COMPLETED');

    const job = await prisma.analysisJob.findUnique({
      where: { id: submitted.job.id },
      include: {
        pageEvidence: true,
        analysisResult: true,
        blueprintArtifacts: true,
      },
    });
    expect(job).not.toBeNull();
    expect(job!.pageEvidence).toHaveLength(2); // '/' and '/features'

    // Validate persisted per-page snapshot in storage with PageExtractedEvidenceSchema
    const homeEvidenceRow = job!.pageEvidence.find((e) => e.pageUrl === `${testBaseUrl}/`);
    expect(homeEvidenceRow?.domSnapshotStorageKey).toBeTruthy();
    const rawSnapshotText = fs.readFileSync(
      path.join(storageDir, homeEvidenceRow!.domSnapshotStorageKey!),
      'utf8'
    );
    const homeSnapshotJson = JSON.parse(rawSnapshotText);
    const parsedPageEvidence = PageExtractedEvidenceSchema.parse(homeSnapshotJson.structuredEvidence);
    expect(parsedPageEvidence.pageUrl).toBe(`${testBaseUrl}/`);

    // Validate persisted site-wide SiteExtractedEvidence schema in analysis_results.design_token_summary
    const tokenSummary = JSON.parse(job!.analysisResult!.designTokenSummary);
    const siteEvidence = SiteExtractedEvidenceSchema.parse(tokenSummary.siteEvidence);
    expect(siteEvidence.pageCount).toBe(2);
    expect(siteEvidence.viewportsTested).toEqual(['desktop', 'tablet', 'mobile']);

    // 1. Dominant & recurring colors with exact hex & element provenance
    const hexes = new Set(siteEvidence.dominantColors.map((c) => c.hex));
    expect(hexes.has('#F4EDE0')).toBe(true);
    expect(hexes.has('#14213D')).toBe(true);
    expect(hexes.has('#FF6B5B')).toBe(true);
    expect(siteEvidence.dominantColors[0].provenance.selectorHint).toBeTruthy();
    expect(siteEvidence.dominantColors[0].measurementKind).toBe('EXACT_COMPUTED');

    // 2. Typography hierarchy with computed metrics & provenance
    const roles = new Set(siteEvidence.typographyHierarchy.map((t) => t.role));
    expect(roles.has('Heading 1')).toBe(true);
    expect(roles.has('Heading 2')).toBe(true);
    expect(roles.has('Body')).toBe(true);
    expect(roles.has('Action / Button')).toBe(true);
    const h1Token = siteEvidence.typographyHierarchy.find((t) => t.role === 'Heading 1');
    expect(h1Token?.fontSize).toBe('44px');
    expect(h1Token?.provenance.elementTag).toBe('h1');

    // 3. Spacing patterns & layout widths
    expect(siteEvidence.spacingScale.some((s) => s.value === '64px' && s.property === 'padding-top')).toBe(true);
    expect(siteEvidence.spacingScale.some((s) => s.value === '24px' && s.property === 'gap')).toBe(true);
    expect(siteEvidence.layoutWidths.some((lw) => lw.cssMaxWidth === '1120px' && lw.renderedWidthPx <= 1120)).toBe(true);

    // 4. Grid and Flexbox structures
    const gridContainer = siteEvidence.gridAndFlexStructures.find(
      (g) => g.display === 'grid' && g.selectorHint.includes('feature-grid')
    );
    expect(gridContainer).toBeDefined();
    expect(gridContainer?.trackCountEstimate).toBe(3);
    expect(gridContainer?.gap).toBe('24px');

    const flexNav = siteEvidence.gridAndFlexStructures.find((g) => g.display === 'flex');
    expect(flexNav).toBeDefined();
    expect(flexNav?.flexDirection).toBe('row');

    // 5. Header/Nav & Footer patterns
    expect(siteEvidence.headerPatterns.length).toBeGreaterThanOrEqual(1);
    expect(siteEvidence.headerPatterns[0].navLinkCount).toBe(2);
    expect(siteEvidence.headerPatterns[0].hasSearchControl).toBe(true);
    expect(siteEvidence.headerPatterns[0].position).toBe('sticky');

    expect(siteEvidence.footerPatterns.length).toBeGreaterThanOrEqual(1);
    expect(siteEvidence.footerPatterns[0].columnCountEstimate).toBe(3);
    expect(siteEvidence.footerPatterns[0].copyrightTextPreview).toMatch(/2026 Acme UI Systems/);

    // 6. Buttons & Form controls (without leaking field values!)
    expect(siteEvidence.buttons.some((b) => b.label === 'Get Started' && b.backgroundColor === '#FF6B5B')).toBe(true);
    expect(siteEvidence.buttons.some((b) => b.label === 'Learn More' && b.variantEstimate === 'secondary')).toBe(true);
    expect(siteEvidence.formControls).toHaveLength(1);
    expect(siteEvidence.formControls[0].methodAttribute).toBe('POST');
    expect(siteEvidence.formControls[0].backendBehaviorObservable).toBe(false);
    expect(siteEvidence.formControls[0].controls[0].inputType).toBe('email');
    expect(JSON.stringify(siteEvidence.formControls)).not.toContain('should-never-be-collected@secret.test');

    // 7. Media references (loaded vs missing/missing-alt)
    const loadedLogo = siteEvidence.mediaReferences.find((m) => m.src?.includes('/logo.png'));
    expect(loadedLogo?.loaded).toBe(true);
    expect(loadedLogo?.alt).toBe('Acme Brand Diagram');
    expect(loadedLogo?.hasMissingAlt).toBe(false);

    const brokenImg = siteEvidence.mediaReferences.find((m) => m.src?.includes('/missing-hero.png'));
    expect(brokenImg?.loaded).toBe(false);
    expect(brokenImg?.hasMissingAlt).toBe(true);

    // 8. Responsive layouts across desktop, tablet, and mobile + observed layout shifts
    const homeDesktop = siteEvidence.responsiveComparison.byViewport.find(
      (v) => v.pageUrl === `${testBaseUrl}/` && v.viewport === 'desktop'
    );
    const homeMobile = siteEvidence.responsiveComparison.byViewport.find(
      (v) => v.pageUrl === `${testBaseUrl}/` && v.viewport === 'mobile'
    );
    expect(homeDesktop?.layout.h1FontSize).toBe('44px');
    expect(homeMobile?.layout.h1FontSize).toBe('28px');
    expect(homeDesktop?.layout.mobileToggleVisible).toBe(false);
    expect(homeMobile?.layout.mobileToggleVisible).toBe(true);
    expect(siteEvidence.responsiveComparison.observedShifts.some((s) => /Grid layout shifts/i.test(s))).toBe(true);

    // 9. Visible interactions & safe probing outcomes
    const probedDisclosure = siteEvidence.visibleInteractions.find(
      (vi) => vi.interactionKind === 'disclosure' && vi.probeMode === 'SAFE_STATE_PROBED'
    );
    expect(probedDisclosure?.stateChanged).toBe(true);
    expect(probedDisclosure?.observedOutcome).toMatch(/details\.open: false -> true/);

    const probedTab = siteEvidence.visibleInteractions.find(
      (vi) =>
        vi.interactionKind === 'tab' &&
        vi.probeMode === 'SAFE_STATE_PROBED' &&
        vi.triggerLabel === 'Tokens'
    );
    expect(probedTab?.stateChanged).toBe(true);
    expect(probedTab?.observedOutcome).toMatch(/controlledPanelHidden: true -> false/);

    // 10. Repeated shared components identified consistently vs page-specific sections
    const sharedNames = new Set(siteEvidence.sharedComponents.map((sc) => sc.componentName));
    expect(sharedNames.has('HeaderNav')).toBe(true);
    expect(sharedNames.has('Footer')).toBe(true);
    expect(sharedNames.has('RepeatedCardGroup')).toBe(true);
    const sharedCards = siteEvidence.sharedComponents.find(
      (sc) => sc.componentName === 'RepeatedCardGroup'
    );
    expect(sharedCards?.pageCount).toBe(2);
    expect(sharedCards?.consistencyScore).toBe(1);

    const featuresPageSections = siteEvidence.pageSpecificSections.find(
      (ps) => ps.pageUrl === `${testBaseUrl}/features`
    );
    expect(
      featuresPageSections?.sections.some((sec) =>
        sec.headingText?.includes('Specification Comparison')
      )
    ).toBe(true);

    // 11. Direct-vs-inferred manifest & uncertainty reporting
    expect(siteEvidence.directVsInferredManifest.exactComputedCount).toBeGreaterThan(0);
    expect(siteEvidence.directVsInferredManifest.exactDomCount).toBeGreaterThan(0);
    expect(siteEvidence.directVsInferredManifest.derivedEstimateCount).toBeGreaterThan(0);
    expect(siteEvidence.directVsInferredManifest.inferredPatternCount).toBeGreaterThan(0);

    const uncertaintyCats = new Set(siteEvidence.uncertainties.map((u) => u.category));
    expect(uncertaintyCats.has('MISSING_ALT')).toBe(true);
    expect(uncertaintyCats.has('INCOMPLETE_MEDIA')).toBe(true);
    expect(uncertaintyCats.has('BACKEND_UNOBSERVABLE')).toBe(true);
    expect(uncertaintyCats.has('RESPONSIVE_BREAKPOINT_GAP')).toBe(true);

    // Verify blueprint uses real observed radii ([8px, 6px]) rather than invented defaults
    const bp = job!.blueprintArtifacts[0];
    const bpSpec = JSON.parse(bp.designSystemSpec);
    expect(bpSpec.radii).toContain('8px');
  }, 60_000);

  it('handles sparse/incomplete pages gracefully and reports uncertainty without inventing missing buttons, forms, grids, or CSS rules', async () => {
    const ssrfOptions = {
      resolveDns: false,
      allowTestLoopbackPorts: [testPort],
    };
    const limits = {
      maxCrawlDepth: 1,
      maxPagesPerJob: 1,
      minTimeoutMs: 5_000,
      maxTimeoutMs: 60_000,
      defaultTimeoutMs: 45_000,
      pageTimeoutMs: 20_000,
    };

    const queue = new DurableDatabaseJobQueue(repo);
    const orchestrator = new JobOrchestrator(repo, queue, { ssrfOptions, limits });
    const submitted = await orchestrator.submitJob({
      userId,
      targetUrl: `${testBaseUrl}/minimal`,
      crawlDepth: 1,
      viewports: ['desktop'],
      timeoutMs: 45_000,
    });

    const backend = new PlaywrightInspectionBackend({
      storage: new LocalStorageService(storageDir),
      useIsolatedSubprocess: true,
      executablePath: CHROMIUM_EXECUTABLE ?? undefined,
      ...ssrfOptions,
    });
    const processor = new AnalysisJobProcessor(repo, backend, { limits });
    const worker = new WorkerRunner(repo, queue, processor, {
      workerId: 'worker-evidence-minimal',
      concurrency: 1,
    });

    const outcomes = await worker.runAvailableCycle();
    expect(outcomes[0].outcome).toBe('COMPLETED');

    const job = await prisma.analysisJob.findUnique({
      where: { id: submitted.job.id },
      include: { analysisResult: true, blueprintArtifacts: true },
    });
    const tokenSummary = JSON.parse(job!.analysisResult!.designTokenSummary);
    const siteEvidence = SiteExtractedEvidenceSchema.parse(tokenSummary.siteEvidence);

    // Zero hallucinated elements on a bare text page
    expect(siteEvidence.buttons).toHaveLength(0);
    expect(siteEvidence.formControls).toHaveLength(0);
    expect(siteEvidence.headerPatterns).toHaveLength(0);
    expect(siteEvidence.footerPatterns).toHaveLength(0);
    expect(siteEvidence.gridAndFlexStructures).toHaveLength(0);
    expect(siteEvidence.mediaReferences).toHaveLength(0);

    // Blueprint does not fabricate spacing/radii when none exist
    const bpSpec = JSON.parse(job!.blueprintArtifacts[0].designSystemSpec);
    expect(bpSpec.radii).toEqual([]);

    // Explicit uncertainties reported cleanly
    const uncertaintyCats = new Set(siteEvidence.uncertainties.map((u) => u.category));
    expect(uncertaintyCats.has('EMPTY_OR_MINIMAL_DOM')).toBe(true);
    expect(uncertaintyCats.has('RESPONSIVE_BREAKPOINT_GAP')).toBe(true);
  }, 45_000);
});
