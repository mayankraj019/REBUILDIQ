import type { RecordPageEvidenceInput, SaveAnalysisAndBlueprintInput } from '@/lib/db/types';
import type {
  ExecutionContext,
  InspectedPageArtifact,
  JobExecutionBackend,
} from '@/lib/jobs/processor';
import { validatePublicTargetUrl } from '@/lib/jobs/ssrf';
import type { StorageService } from '@/lib/supabase/storage';
import { LocalStorageService } from '@/lib/storage';
import { buildFencedAiEvidencePayload, sanitizeUntrustedText } from './sanitizer';
import {
  analyzeSiteLayoutAndComponents,
  type DiscoveryCoverageSummary,
} from './layout-analyzer';
import { executePlaywrightInspection } from './sandbox-bridge';
import type { PlaywrightInspectorOptions } from './playwright-inspector';

export interface PlaywrightBackendOptions extends PlaywrightInspectorOptions {
  useIsolatedSubprocess?: boolean;
  storage?: StorageService;
}

/**
 * Production website-inspection backend powered by isolated Playwright Chromium,
 * network-layer SsrfEgressProxy, zero-secret child sandbox, and fenced evidence synthesis.
 */
export class PlaywrightInspectionBackend implements JobExecutionBackend {
  private readonly storage: StorageService;

  constructor(private readonly options: PlaywrightBackendOptions = {}) {
    this.storage = options.storage ?? new LocalStorageService();
  }

  async validateTarget(ctx: ExecutionContext): Promise<void> {
    await validatePublicTargetUrl(ctx.targetUrl, {
      resolveDns: this.options.resolveDns,
      dnsLookup: this.options.dnsLookup,
      blockedInternalHosts: this.options.blockedInternalHosts,
      allowTestLoopbackPorts: this.options.allowTestLoopbackPorts,
      timeoutMs: Math.min(3000, ctx.pageTimeoutMs),
    });
  }

  getSsrfValidationOptions() {
    return {
      resolveDns: this.options.resolveDns,
      dnsLookup: this.options.dnsLookup,
      blockedInternalHosts: this.options.blockedInternalHosts,
      allowTestLoopbackPorts: this.options.allowTestLoopbackPorts,
    };
  }

  async inspectPage(
    ctx: ExecutionContext,
    pageUrl: string,
    _depth: number,
    _isEntryPage: boolean
  ): Promise<InspectedPageArtifact> {
    const result = await executePlaywrightInspection(
      {
        jobId: ctx.jobId,
        userId: ctx.userId,
        targetUrl: pageUrl,
        normalizedDomain: ctx.normalizedDomain,
        viewports: ctx.viewports,
        pageTimeoutMs: ctx.pageTimeoutMs,
        signal: ctx.signal,
        onViewportCaptured: ctx.onViewportCaptured,
      },
      {
        ...this.options,
        storage: this.storage,
        useIsolatedSubprocess: this.options.useIsolatedSubprocess ?? true,
      }
    );

    return {
      httpStatus: result.httpStatus,
      evidence: result.evidence,
      discoveredLinks: result.discoveredLinks,
      linkCandidates: result.linkCandidates,
      dynamicSignals: result.dynamicSignals,
      blockedEgressAttempts: result.blockedEgressAttempts,
    };
  }

  async synthesizeBlueprint(
    ctx: ExecutionContext,
    collectedEvidence: RecordPageEvidenceInput[],
    discoveryReport?: DiscoveryCoverageSummary
  ): Promise<SaveAnalysisAndBlueprintInput> {
    // Fence untrusted scraped data before constructing downstream synthesis prompts
    const fencedPayload = buildFencedAiEvidencePayload(collectedEvidence);

    const primaryEvidence = collectedEvidence[0];
    const siteLayout = analyzeSiteLayoutAndComponents(collectedEvidence);

    // Aggregate observed colors and typography across ALL accessible inspected pages
    const mergedColorMap = new Map<string, { hex: string; usage: string }>();
    const mergedTypoMap = new Map<
      string,
      { role: string; fontFamily: string; fontSize: string; fontWeight: string }
    >();

    for (const ev of collectedEvidence) {
      const colors = Array.isArray(ev.computedColors)
        ? (ev.computedColors as Array<{ hex: string; usage: string }>)
        : [];
      for (const c of colors) {
        if (c.hex && !mergedColorMap.has(c.hex)) {
          mergedColorMap.set(c.hex, c);
        }
      }

      const typo = Array.isArray(ev.computedTypography)
        ? (ev.computedTypography as Array<{
            role: string;
            fontFamily: string;
            fontSize: string;
            fontWeight: string;
          }>)
        : [];
      for (const t of typo) {
        if (t.role && !mergedTypoMap.has(t.role)) {
          mergedTypoMap.set(t.role, t);
        }
      }
    }

    const observedColors = Array.from(mergedColorMap.values());
    const observedTypography = Array.from(mergedTypoMap.values());
    const observedComponents = siteLayout.recurringComponents.map((c) => c.component);

    const totalScreenshots = collectedEvidence.reduce(
      (sum, ev) => sum + (ev.screenshots?.length ?? 0),
      0
    );

    const rawArtifactStorageKey = `${ctx.userId}/${ctx.jobId}/fenced-ai-input.txt`;
    await this.storage.upload(
      rawArtifactStorageKey,
      Buffer.from(fencedPayload, 'utf8'),
      'text/plain'
    );

    const paletteColors =
      observedColors.length > 0
        ? observedColors.slice(0, 8).map((c, idx) => ({
            name: `Observed Token ${idx + 1}`,
            hex: sanitizeUntrustedText(c.hex, 20),
            role: sanitizeUntrustedText(c.usage, 60),
          }))
        : [{ name: 'Primary Ink', hex: '#14213D', role: 'default' }];

    const typographyTokens =
      observedTypography.length > 0
        ? observedTypography.map((t) => ({
            token: sanitizeUntrustedText(t.role, 30).toLowerCase().replace(/\s+/g, '-'),
            font: sanitizeUntrustedText(t.fontFamily, 80),
            size: sanitizeUntrustedText(t.fontSize, 20),
            weight: sanitizeUntrustedText(t.fontWeight, 20),
          }))
        : [{ token: 'body', font: 'system-ui', size: '16px', weight: '400' }];

    const componentNodes =
      siteLayout.recurringComponents.length > 0
        ? siteLayout.recurringComponents.map((comp) => ({
            name: sanitizeUntrustedText(comp.component, 40),
            purpose: comp.sharedShell
              ? `Shared layout shell component detected across ${comp.pageCount}/${comp.totalInspected} inspected page(s)`
              : `Component observed on ${comp.pageCount}/${comp.totalInspected} inspected page(s)`,
            observedSource: sanitizeUntrustedText(
              primaryEvidence?.pageTitle || ctx.normalizedDomain,
              80
            ),
            props: ['className', 'children'],
          }))
        : [
            {
              name: 'PageShell',
              purpose: 'Primary semantic layout shell',
              observedSource: ctx.normalizedDomain,
              props: ['children'],
            },
          ];

    const summary = `Observed ${collectedEvidence.length} public page(s) on ${ctx.normalizedDomain} (${totalScreenshots} screenshot captures across ${ctx.viewports.join(', ')}; partial controlled coverage). Primary title: "${sanitizeUntrustedText(primaryEvidence?.pageTitle || ctx.normalizedDomain, 120)}".`;

    return {
      provider: 'mock',
      modelName: process.env.GEMINI_MODEL || 'gemini-2.5-flash',
      architectureSummary: summary,
      detectedPatterns: observedComponents,
      designTokenSummary: {
        palette: paletteColors.map((c) => c.hex),
        typographyCount: typographyTokens.length,
        commonLayouts: siteLayout.commonLayouts,
        recurringComponents: siteLayout.recurringComponents,
      },
      evidenceCoverage: discoveryReport ?? {
        coverageMode: 'PARTIAL_CONTROLLED',
        isExhaustive: false,
        inspectedPagesCount: collectedEvidence.length,
        totalScreenshots,
        viewports: ctx.viewports,
        layoutSummary: {
          commonLayouts: siteLayout.commonLayouts,
          recurringComponents: siteLayout.recurringComponents,
        },
      },
      confidenceScore: 0.9,
      rawArtifactStorageKey,
      blueprintVersion: '1.0.0',
      designSystemSpec: {
        colors: paletteColors,
        typography: typographyTokens,
        spacingScale: ['8px', '16px', '24px', '32px', '64px'],
        radii: ['6px', '8px', '12px'],
      },
      componentArchitecture: componentNodes,
      stateInteractions: [
        {
          component: componentNodes[0]?.name || 'Navigation',
          trigger: 'Viewport resize / keyboard focus',
          expectedState: 'Adapts cleanly across inspected breakpoints with accessible focus rings',
          accessibilityNote: 'Maintain landmark semantics and keyboard navigation',
        },
      ],
      recommendedStack: [
        {
          layer: 'Framework',
          choice: 'Next.js App Router + TypeScript',
          rationale: `Matches modular component layout observed across ${collectedEvidence.length} inspected page(s)`,
        },
        {
          layer: 'Styling',
          choice: 'Tailwind CSS design tokens',
          rationale: 'Maps directly to extracted color palette and computed typography scale',
        },
      ],
      prompts: [
        {
          phaseNumber: 1,
          targetTool: 'antigravity',
          title: 'Design System & Layout Shell',
          objective: `Configure observed color and typography tokens for ${ctx.normalizedDomain}`,
          promptMarkdown: `# Phase 1: Design Tokens\n\nImplement tokens derived from ${ctx.normalizedDomain} (${paletteColors.map((c) => c.hex).join(', ')}).`,
        },
        {
          phaseNumber: 2,
          targetTool: 'antigravity',
          title: 'Observed Component Structure',
          objective: 'Build semantic layout components matching captured evidence',
          promptMarkdown: `# Phase 2: Components\n\nBuild ${componentNodes.map((c) => c.name).join(', ')} matching captured ${ctx.viewports.join('/')} screenshots.`,
        },
        {
          phaseNumber: 3,
          targetTool: 'antigravity',
          title: 'Responsive States & Accessibility',
          objective: 'Implement keyboard accessibility and responsive layout rules',
          promptMarkdown: `# Phase 3: Accessibility & States\n\nEnsure WCAG keyboard navigation and responsive parity across ${ctx.viewports.join(', ')}.`,
        },
        {
          phaseNumber: 4,
          targetTool: 'antigravity',
          title: 'Verification & QA',
          objective: 'Validate layout accuracy, semantic landmarks, and performance',
          promptMarkdown: `# Phase 4: QA\n\nVerify typecheck, tests, and responsive screenshots.`,
        },
      ],
    };
  }
}
