import type { RecordPageEvidenceInput } from '@/lib/db/types';
import type { DomNodeSummary } from '@/lib/analysis/types';
import type { DynamicNavigationSignals } from './discovery';

export interface RouteInventoryEntry {
  url: string;
  normalizedUrl: string;
  finalUrl?: string | null;
  discoveredPageId?: string | null;
  depth: number;
  isEntryPage: boolean;
  classification:
    | 'ENTRY'
    | 'NAVIGATION'
    | 'CONTENT'
    | 'EXTERNAL'
    | 'BLOCKED'
    | 'SKIPPED'
    | 'FAILED';
  status: 'COMPLETED' | 'FAILED' | 'SKIPPED' | 'DISCOVERED';
  httpStatus: number | null;
  pageTitle: string | null;
  layoutType: string | null;
  metaSummary: Record<string, string>;
  screenshotCount: number;
  errorCode?: string | null;
  reason?: string | null;
  discoveredFrom?: string | null;
}

export interface RecurringComponentSummary {
  component: string;
  pageCount: number;
  totalInspected: number;
  frequencyPercent: number;
  sharedShell: boolean;
}

export interface CommonLayoutSummary {
  layoutType: string;
  count: number;
  pages: string[];
}

export interface DiscoveryCoverageSummary {
  coverageMode: 'PARTIAL_CONTROLLED';
  isExhaustive: false;
  entryUrl: string;
  crawlDepthLimit: number;
  maxPagesLimit: number;
  inspectedPagesCount: number;
  failedPagesCount: number;
  skippedPagesCount: number;
  externalLinksIgnoredCount: number;
  duplicateLinksCollapsedCount: number;
  securityBlockedCount: number;
  dynamicNavigationDetected: boolean;
  frameworkHint: string | null;
  limitsHit: string[];
  limitations: string[];
  layoutSummary: {
    commonLayouts: CommonLayoutSummary[];
    recurringComponents: RecurringComponentSummary[];
  };
  routeInventory: RouteInventoryEntry[];
}

/**
 * Classifies an inspected page's structural layout archetype based on observed DOM
 * landmarks, semantic components, and route cues.
 */
export function inferPageLayoutType(evidence: RecordPageEvidenceInput): string {
  const components = new Set(
    Array.isArray(evidence.detectedComponents) ? (evidence.detectedComponents as string[]) : []
  );
  const landmarks = Array.isArray(evidence.domStructure)
    ? (evidence.domStructure as DomNodeSummary[])
    : [];
  const tags = new Set(landmarks.map((l) => l.tag.toLowerCase()));
  const titleAndUrl = `${evidence.pageTitle} ${evidence.pageUrl}`.toLowerCase();

  if (/pricing|plans|billing|tiers/.test(titleAndUrl) && (components.has('GridSection') || components.has('DataTable'))) {
    return 'Pricing / Plan Matrix';
  }
  if (tags.has('article') || (/docs|guide|blog|article|changelog/.test(titleAndUrl) && tags.has('aside'))) {
    return 'Documentation / Article';
  }
  if (components.has('FormSection') && /contact|support|demo|request|feedback/.test(titleAndUrl)) {
    return 'Form / Contact';
  }
  if (tags.has('aside') && (components.has('DataTable') || components.has('GridSection'))) {
    return 'Application / Dashboard Shell';
  }
  if (
    landmarks.some((l) => l.tag === 'h1') &&
    (components.has('GridSection') || landmarks.filter((l) => l.tag === 'section').length >= 1)
  ) {
    return 'Landing / Marketing';
  }
  return 'Content Page';
}

export function analyzeSiteLayoutAndComponents(evidenceList: RecordPageEvidenceInput[]): {
  layoutByUrl: Map<string, string>;
  commonLayouts: CommonLayoutSummary[];
  recurringComponents: RecurringComponentSummary[];
} {
  const totalInspected = evidenceList.length;
  const layoutByUrl = new Map<string, string>();
  const layoutGroups = new Map<string, string[]>();
  const componentCounts = new Map<string, number>();

  for (const ev of evidenceList) {
    const layout = inferPageLayoutType(ev);
    layoutByUrl.set(ev.pageUrl, layout);

    const existingPages = layoutGroups.get(layout) ?? [];
    existingPages.push(ev.pageUrl);
    layoutGroups.set(layout, existingPages);

    const components = Array.isArray(ev.detectedComponents)
      ? Array.from(new Set(ev.detectedComponents as string[]))
      : [];
    for (const comp of components) {
      componentCounts.set(comp, (componentCounts.get(comp) ?? 0) + 1);
    }
  }

  const commonLayouts: CommonLayoutSummary[] = Array.from(layoutGroups.entries())
    .sort((a, b) => b[1].length - a[1].length)
    .map(([layoutType, pages]) => ({
      layoutType,
      count: pages.length,
      pages,
    }));

  const recurringComponents: RecurringComponentSummary[] = Array.from(componentCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([component, pageCount]) => {
      const freq = totalInspected > 0 ? Math.round((pageCount / totalInspected) * 100) : 0;
      const isShellName = component === 'HeaderNav' || component === 'Footer';
      const sharedShell =
        (totalInspected >= 2 && pageCount >= 2 && freq >= 60) ||
        (totalInspected === 1 && isShellName);
      return {
        component,
        pageCount,
        totalInspected,
        frequencyPercent: freq,
        sharedShell,
      };
    });

  return {
    layoutByUrl,
    commonLayouts,
    recurringComponents,
  };
}

export function buildDiscoveryCoverageReport(params: {
  entryUrl: string;
  crawlDepthLimit: number;
  maxPagesLimit: number;
  collectedEvidence: RecordPageEvidenceInput[];
  routeInventory: RouteInventoryEntry[];
  duplicateLinksCollapsedCount: number;
  externalLinksIgnoredCount: number;
  securityBlockedCount: number;
  dynamicSignals: DynamicNavigationSignals;
  limitsHit: Set<string>;
}): DiscoveryCoverageSummary {
  const layoutAnalysis = analyzeSiteLayoutAndComponents(params.collectedEvidence);

  // Enrich completed route entries with inferred layout archetype
  const enrichedInventory = params.routeInventory.map((entry) => {
    if (entry.status !== 'COMPLETED') return entry;
    const matchedLayout =
      layoutAnalysis.layoutByUrl.get(entry.finalUrl || entry.url) ||
      layoutAnalysis.layoutByUrl.get(entry.url) ||
      entry.layoutType;
    return {
      ...entry,
      layoutType: matchedLayout ?? 'Content Page',
    };
  });

  const inspectedPagesCount = enrichedInventory.filter((r) => r.status === 'COMPLETED').length;
  const failedPagesCount = enrichedInventory.filter((r) => r.status === 'FAILED').length;
  const skippedPagesCount = enrichedInventory.filter((r) => r.status === 'SKIPPED').length;
  const limitsHitArr = Array.from(params.limitsHit);

  const limitations: string[] = [
    `Controlled partial crawl capped at depth ${params.crawlDepthLimit} and max ${params.maxPagesLimit} page(s); full-site exhaustiveness is not claimed.`,
  ];
  if (limitsHitArr.includes('MAX_PAGES_REACHED')) {
    limitations.push(
      `Additional discovered same-site routes were skipped after reaching the ${params.maxPagesLimit}-page per-job limit.`
    );
  }
  if (limitsHitArr.includes('MAX_DEPTH_REACHED')) {
    limitations.push(
      `Links deeper than crawlDepth=${params.crawlDepthLimit} were recorded as skipped and not followed.`
    );
  }
  if (limitsHitArr.includes('TIME_BUDGET_REACHED')) {
    limitations.push(
      'Crawl stopped early because remaining job time budget was reserved for synthesis and safe completion.'
    );
  }
  if (failedPagesCount > 0) {
    limitations.push(
      `${failedPagesCount} page(s) returned errors, access restrictions, or timeouts and could not be captured.`
    );
  }
  if (params.dynamicSignals.hasClientSideRouting) {
    limitations.push(
      `Client-side / dynamic navigation detected${
        params.dynamicSignals.frameworkHint ? ` (${params.dynamicSignals.frameworkHint})` : ''
      } (${params.dynamicSignals.interactiveNavButtonCount} interactive nav trigger(s), ${params.dynamicSignals.hashRouteCount} hash route(s)); dynamic JS-only routes requiring clicks were not executed to avoid state mutations.`
    );
  }
  if (params.externalLinksIgnoredCount > 0) {
    limitations.push(
      `${params.externalLinksIgnoredCount} external third-party domain link(s) were separated and excluded from crawling.`
    );
  }
  if (params.securityBlockedCount > 0) {
    limitations.push(
      `${params.securityBlockedCount} link(s) or redirect(s) violated SSRF, scheme, or internal-service restrictions and were blocked.`
    );
  }

  return {
    coverageMode: 'PARTIAL_CONTROLLED',
    isExhaustive: false,
    entryUrl: params.entryUrl,
    crawlDepthLimit: params.crawlDepthLimit,
    maxPagesLimit: params.maxPagesLimit,
    inspectedPagesCount,
    failedPagesCount,
    skippedPagesCount,
    externalLinksIgnoredCount: params.externalLinksIgnoredCount,
    duplicateLinksCollapsedCount: params.duplicateLinksCollapsedCount,
    securityBlockedCount: params.securityBlockedCount,
    dynamicNavigationDetected: params.dynamicSignals.hasClientSideRouting,
    frameworkHint: params.dynamicSignals.frameworkHint,
    limitsHit: limitsHitArr,
    limitations,
    layoutSummary: {
      commonLayouts: layoutAnalysis.commonLayouts,
      recurringComponents: layoutAnalysis.recurringComponents,
    },
    routeInventory: enrichedInventory,
  };
}
