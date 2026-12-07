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
import {
  buildPageExtractedEvidence,
  synthesizeSiteExtractedEvidence,
} from './evidence-extractor';
import type { PageExtractedEvidence } from './evidence-schema';
import { sanitizeExtractedPageData } from './extractor';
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

    // Derive Zod-validated PageExtractedEvidence for every inspected page
    const pageEvidenceDocs: PageExtractedEvidence[] = collectedEvidence.map((ev) => {
      if (ev.structuredEvidence) {
        return ev.structuredEvidence;
      }
      const fallbackRaw = sanitizeExtractedPageData(ev.pageUrl, {
        pageTitle: ev.pageTitle,
        meta: (ev.metaTags ?? {}) as Record<string, string>,
        scrollHeight: 0,
        domNodeCount: ev.domNodeCount ?? 0,
        domOutline: Array.isArray(ev.domStructure) ? (ev.domStructure as any[]) : [],
        typography: Array.isArray(ev.computedTypography) ? (ev.computedTypography as any[]) : [],
        colors: Array.isArray(ev.computedColors) ? (ev.computedColors as any[]) : [],
        spacing: Array.isArray(ev.computedSpacing) ? (ev.computedSpacing as any[]) : [],
        detectedComponents: Array.isArray(ev.detectedComponents)
          ? (ev.detectedComponents as string[])
          : [],
        links: [],
        hasPasswordInput: false,
        hasCaptchaWidget: false,
        bodyTextSnippet: '',
      });
      return buildPageExtractedEvidence({
        pageUrl: ev.pageUrl,
        sanitized: fallbackRaw,
      });
    });

    const siteEvidence = synthesizeSiteExtractedEvidence({
      normalizedDomain: ctx.normalizedDomain,
      pages: pageEvidenceDocs,
      viewportsTested: ctx.viewports,
    });

    const extractedEvidenceKey = `${ctx.userId}/${ctx.jobId}/extracted-evidence.json`;
    await this.storage.upload(
      extractedEvidenceKey,
      Buffer.from(JSON.stringify(siteEvidence, null, 2), 'utf8'),
      'application/json'
    );

    const observedComponents = Array.from(
      new Set([
        ...siteLayout.recurringComponents.map((c) => c.component),
        ...siteEvidence.reusableComponents.map((c) => c.componentName),
      ])
    );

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
      siteEvidence.dominantColors.length > 0
        ? siteEvidence.dominantColors.slice(0, 8).map((c, idx) => ({
            name: `Observed Color ${idx + 1} (${c.semanticRoleEstimate})`,
            hex: sanitizeUntrustedText(c.hex, 20),
            role: `${sanitizeUntrustedText(c.usage, 60)} [${c.provenance.selectorHint}]`,
          }))
        : [];

    const typographyTokens =
      siteEvidence.typographyHierarchy.length > 0
        ? siteEvidence.typographyHierarchy.map((t) => ({
            token: sanitizeUntrustedText(t.role, 30).toLowerCase().replace(/[^a-z0-9]+/g, '-'),
            font: sanitizeUntrustedText(t.fontFamily, 80),
            size: sanitizeUntrustedText(t.fontSize, 20),
            weight: sanitizeUntrustedText(t.fontWeight, 20),
          }))
        : [];

    const observedRadii = Array.from(
      new Set(
        siteEvidence.buttons
          .map((b) => b.borderRadius)
          .filter((r): r is string => Boolean(r && r !== '0px'))
      )
    ).slice(0, 8);

    const observedSpacingScale = Array.from(
      new Set(siteEvidence.spacingScale.map((s) => s.value))
    ).slice(0, 12);

    const componentNodes = [
      ...siteEvidence.sharedComponents.map((sc) => ({
        name: sanitizeUntrustedText(sc.componentName, 48),
        purpose: `Shared cross-page component (${sc.pageCount}/${sc.totalPagesInspected} pages, consistency ${Math.round(sc.consistencyScore * 100)}%)`,
        observedSource: sanitizeUntrustedText(
          sc.provenanceList[0]
            ? `${sc.provenanceList[0].selectorHint} (${sc.provenanceList[0].pageUrl})`
            : ctx.normalizedDomain,
          120
        ),
        props: ['className', 'children'],
      })),
      ...siteEvidence.pageSpecificSections.flatMap((ps) =>
        ps.sections.slice(0, 6).map((sec) => ({
          name: sanitizeUntrustedText(sec.sectionKey, 48),
          purpose: `Page-specific ${sec.sectionRoleEstimate}${sec.headingText ? `: "${sanitizeUntrustedText(sec.headingText, 60)}"` : ''}`,
          observedSource: sanitizeUntrustedText(`${sec.provenance.selectorHint} (${sec.provenance.pageUrl})`, 120),
          props: ['children'],
        }))
      ),
    ];

    const mappedInteractions =
      siteEvidence.visibleInteractions.length > 0
        ? siteEvidence.visibleInteractions.slice(0, 12).map((vi) => ({
            component: `${vi.elementTag} (${vi.triggerLabel})`,
            trigger: vi.interactionKind,
            expectedState: `${vi.probeMode}: ${vi.observedOutcome}`,
            accessibilityNote: `Provenance: ${vi.provenance.selectorHint} on ${vi.provenance.pageUrl}`,
          }))
        : [
            {
              component: 'Static Document',
              trigger: 'None observed in visible DOM',
              expectedState: 'No interactive disclosure, tab, or stateful controls observed; interactive behavior uncertain.',
              accessibilityNote: 'Maintain landmark semantics and keyboard navigation',
            },
          ];

    const summary = `Observed ${collectedEvidence.length} public page(s) on ${ctx.normalizedDomain} (${totalScreenshots} screenshot captures across ${ctx.viewports.join(', ')}; partial controlled coverage; ${siteEvidence.directVsInferredManifest.exactComputedCount} computed + ${siteEvidence.directVsInferredManifest.exactDomCount} DOM direct observations). Primary title: "${sanitizeUntrustedText(primaryEvidence?.pageTitle || ctx.normalizedDomain, 120)}".`;

    return {
      provider: 'mock',
      modelName: process.env.GEMINI_MODEL || 'gemini-2.5-flash',
      architectureSummary: summary,
      detectedPatterns: observedComponents,
      designTokenSummary: {
        palette: paletteColors.map((c) => c.hex),
        typographyCount: typographyTokens.length,
        spacingScale: observedSpacingScale,
        commonLayouts: siteLayout.commonLayouts,
        recurringComponents: siteLayout.recurringComponents,
        extractedEvidenceStorageKey: extractedEvidenceKey,
        siteEvidence,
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
      confidenceScore: siteEvidence.uncertainties.length > 0 ? 0.85 : 0.92,
      rawArtifactStorageKey,
      blueprintVersion: '1.0.0',
      designSystemSpec: {
        colors: paletteColors,
        typography: typographyTokens,
        spacingScale: observedSpacingScale,
        radii: observedRadii,
      },
      componentArchitecture:
        componentNodes.length > 0
          ? componentNodes
          : [
              {
                name: 'MinimalDocumentShell',
                purpose: 'Minimal DOM structure observed; reusable visual components could not be confidently derived.',
                observedSource: primaryEvidence?.pageUrl || ctx.normalizedDomain,
                props: ['children'],
              },
            ],
      stateInteractions: mappedInteractions,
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
