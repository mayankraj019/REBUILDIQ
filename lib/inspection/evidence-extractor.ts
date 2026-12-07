import type { Page } from 'playwright';
import {
  PageExtractedEvidenceSchema,
  SiteExtractedEvidenceSchema,
  type ButtonControlEvidence,
  type EvidenceProvenance,
  type ExtractedColorEvidence,
  type ExtractedSpacingEvidence,
  type ExtractedTypographyEvidence,
  type FooterPattern,
  type FormEvidence,
  type GridFlexStructureEvidence,
  type HeaderNavPattern,
  type LayoutWidthEvidence,
  type MediaReferenceEvidence,
  type PageExtractedEvidence,
  type PageSectionEvidence,
  type ResponsiveViewportLayout,
  type ReusableVisualComponent,
  type SharedComponentCrossPage,
  type SiteExtractedEvidence,
  type UncertaintyNote,
  type VisibleInteractionEvidence,
} from './evidence-schema';
import type {
  RawResponsiveViewportSnapshot,
  SanitizedBrowserExtraction,
} from './extractor';
import { sanitizeUntrustedText } from './sanitizer';

export interface ProbedInteractionResult {
  elementTag: string;
  selectorHint: string;
  triggerLabel: string;
  interactionKind: 'disclosure' | 'tab' | 'accordion' | 'focusable' | 'link_or_form' | 'uncertain';
  probeMode: 'SAFE_STATE_PROBED' | 'FOCUS_PROBED' | 'PASSIVE_CATALOG_ONLY';
  observedOutcome: string;
  stateChanged: boolean | null;
}

function classifyColorRoleEstimate(
  property: 'background-color' | 'color' | 'border-color',
  elementTag: string,
  hitCount: number
): string {
  if (property === 'background-color') {
    if (elementTag === 'body' || elementTag === 'main' || elementTag === 'html') {
      return 'canvas-surface-estimate';
    }
    if (elementTag === 'button' || elementTag === 'a') {
      return 'interactive-accent-estimate';
    }
    if (elementTag === 'header' || elementTag === 'footer') {
      return 'chrome-surface-estimate';
    }
    return hitCount >= 3 ? 'recurring-surface-estimate' : 'surface-estimate';
  }
  if (property === 'border-color') {
    return 'border-divider-estimate';
  }
  if (elementTag === 'h1' || elementTag === 'h2' || elementTag === 'body') {
    return 'primary-ink-estimate';
  }
  return 'text-ink-estimate';
}

function classifyMediaRoleEstimate(
  mediaType: 'img' | 'svg' | 'video',
  renderedW: number,
  renderedH: number,
  selectorHint: string
): MediaReferenceEvidence['roleEstimate'] {
  if (mediaType === 'video') return 'content_media';
  if (/logo|brand/i.test(selectorHint) || /header/i.test(selectorHint)) {
    return 'logo_or_brand';
  }
  if (mediaType === 'svg' && renderedW <= 48 && renderedH <= 48) {
    return 'icon';
  }
  if (renderedW >= 80 && renderedH >= 60) {
    return 'content_media';
  }
  return mediaType === 'svg' ? 'icon' : 'uncertain';
}

/**
 * Transforms sanitized per-page browser telemetry, responsive viewport measurements,
 * and safe interaction probe results into a Zod-validated `PageExtractedEvidence` document
 * with provenance and explicit uncertainty disclosures.
 */
export function buildPageExtractedEvidence(params: {
  pageUrl: string;
  sanitized: SanitizedBrowserExtraction;
  responsiveLayouts?: RawResponsiveViewportSnapshot[];
  probedInteractions?: ProbedInteractionResult[];
  extractedAt?: string;
}): PageExtractedEvidence {
  const { pageUrl, sanitized } = params;
  const extractedAt = params.extractedAt ?? new Date().toISOString();
  const responsiveLayouts: ResponsiveViewportLayout[] = (params.responsiveLayouts ?? []).map(
    (vp) => ({
      ...vp,
      measurementKind: 'EXACT_COMPUTED' as const,
    })
  );

  // Colors with provenance & computed-vs-estimated roles
  const colorSource =
    sanitized.colorDetails.length > 0
      ? sanitized.colorDetails
      : sanitized.colors.map((c) => ({
          hex: c.hex,
          rgb: c.rgb,
          usage: c.usage,
          property: (/border/i.test(c.usage)
            ? 'border-color'
            : /text/i.test(c.usage)
            ? 'color'
            : 'background-color') as 'background-color' | 'color' | 'border-color',
          hitCount: 1,
          frequencyPercent: c.frequencyPercent ?? 10,
          elementTag: 'body',
          selectorHint: 'body',
        }));

  const colors: ExtractedColorEvidence[] = colorSource.map((c) => ({
    hex: c.hex,
    rgb: c.rgb,
    usage: c.usage,
    property: c.property,
    hitCount: c.hitCount,
    frequencyPercent: Math.min(100, Math.max(0, c.frequencyPercent)),
    semanticRoleEstimate: classifyColorRoleEstimate(c.property, c.elementTag, c.hitCount),
    measurementKind: 'EXACT_COMPUTED',
    provenance: {
      pageUrl,
      elementTag: c.elementTag,
      selectorHint: c.selectorHint,
    },
  }));

  // Typography hierarchy with provenance & font confirmation status
  const typoSource =
    sanitized.typographyDetails.length > 0
      ? sanitized.typographyDetails
      : sanitized.typography.map((t) => ({
          ...t,
          letterSpacing: undefined,
          elementTag: /h1/i.test(t.role)
            ? 'h1'
            : /h2/i.test(t.role)
            ? 'h2'
            : /button/i.test(t.role)
            ? 'button'
            : 'p',
          selectorHint: /h1/i.test(t.role) ? 'h1' : 'body',
          fontLoaded: false,
        }));

  const typography: ExtractedTypographyEvidence[] = typoSource.map((t) => ({
    role: t.role,
    fontFamily: t.fontFamily,
    fontSize: t.fontSize,
    fontWeight: t.fontWeight,
    lineHeight: t.lineHeight,
    letterSpacing: t.letterSpacing,
    sampleText: t.sampleText,
    fontStatus: t.fontLoaded ? 'CONFIRMED_WEB_FONT' : 'SYSTEM_OR_UNCONFIRMED',
    measurementKind: 'EXACT_COMPUTED',
    provenance: {
      pageUrl,
      elementTag: t.elementTag,
      selectorHint: t.selectorHint,
    },
  }));

  // Spacing patterns
  const spacingSource =
    sanitized.spacingDetails.length > 0
      ? sanitized.spacingDetails
      : sanitized.spacing.map((s) => {
          const pxMatch = s.value.match(/^(-?\d+(?:\.\d+)?)px$/i);
          return {
            token: s.token,
            property: /max-width/i.test(s.token) ? 'max-width' : 'padding-top',
            value: s.value,
            valuePx: pxMatch ? Number.parseFloat(pxMatch[1]) : null,
            context: s.context,
            elementTag: s.context || 'section',
            selectorHint: s.context || 'section',
          };
        });

  const spacing: ExtractedSpacingEvidence[] = spacingSource.map((s) => ({
    token: s.token,
    property: s.property,
    value: s.value,
    valuePx: s.valuePx,
    context: s.context,
    measurementKind: 'EXACT_COMPUTED',
    provenance: {
      pageUrl,
      elementTag: s.elementTag,
      selectorHint: s.selectorHint,
    },
  }));

  const layoutWidths: LayoutWidthEvidence[] = sanitized.layoutWidths.map((lw) => ({
    ...lw,
    measurementKind: 'EXACT_COMPUTED',
    provenance: {
      pageUrl,
      elementTag: lw.elementTag,
      selectorHint: lw.selectorHint,
    },
  }));

  const gridAndFlexStructures: GridFlexStructureEvidence[] = sanitized.gridAndFlexStructures.map(
    (gf) => ({
      ...gf,
      measurementKind: 'EXACT_COMPUTED',
      provenance: {
        pageUrl,
        elementTag: gf.elementTag,
        selectorHint: gf.selectorHint,
      },
    })
  );

  const headerPatterns: HeaderNavPattern[] = sanitized.headerPatterns.map((hp) => ({
    ...hp,
    measurementKind: 'EXACT_DOM',
    provenance: {
      pageUrl,
      elementTag: hp.elementTag,
      selectorHint: hp.selectorHint,
    },
  }));

  const footerPatterns: FooterPattern[] = sanitized.footerPatterns.map((fp) => ({
    ...fp,
    measurementKind: 'EXACT_DOM',
    provenance: {
      pageUrl,
      elementTag: fp.elementTag,
      selectorHint: fp.selectorHint,
    },
  }));

  const buttons: ButtonControlEvidence[] = sanitized.buttons.map((b) => ({
    ...b,
    measurementKind: 'EXACT_COMPUTED',
    provenance: {
      pageUrl,
      elementTag: b.elementTag,
      selectorHint: b.selectorHint,
    },
  }));

  const formControls: FormEvidence[] = sanitized.formControls.map((f) => ({
    ...f,
    backendBehaviorObservable: false as const,
    measurementKind: 'EXACT_DOM',
    provenance: {
      pageUrl,
      elementTag: 'form',
      selectorHint: f.formSelectorHint,
    },
  }));

  const mediaReferences: MediaReferenceEvidence[] = sanitized.mediaReferences.map((m) => ({
    mediaType: m.mediaType,
    src: m.src,
    alt: m.alt,
    hasMissingAlt: m.hasMissingAlt,
    renderedWidthPx: m.renderedWidthPx,
    renderedHeightPx: m.renderedHeightPx,
    naturalWidthPx: m.naturalWidthPx,
    naturalHeightPx: m.naturalHeightPx,
    loaded: m.loaded,
    loadingAttr: m.loadingAttr,
    roleEstimate: classifyMediaRoleEstimate(
      m.mediaType,
      m.renderedWidthPx,
      m.renderedHeightPx,
      m.selectorHint
    ),
    measurementKind: 'EXACT_DOM',
    provenance: {
      pageUrl,
      elementTag: m.elementTag,
      selectorHint: m.selectorHint,
    },
  }));

  const reusableComponents: ReusableVisualComponent[] = sanitized.reusablePatterns.map((rp) => ({
    componentName: rp.componentName,
    patternKind: rp.patternKind,
    repeatCount: rp.repeatCount,
    classification: rp.classification,
    confidence: rp.confidence,
    description: rp.description,
    componentSignature: rp.componentSignature,
    provenance: {
      pageUrl,
      elementTag: rp.elementTag,
      selectorHint: rp.selectorHint,
    },
  }));

  const pageSections: PageSectionEvidence[] = sanitized.pageSections.map((ps) => ({
    ...ps,
    measurementKind: 'EXACT_DOM',
    provenance: {
      pageUrl,
      elementTag: ps.elementTag,
      selectorHint: ps.selectorHint,
    },
  }));

  // Combine safe interaction probe findings with passive catalog entries
  const visibleInteractions: VisibleInteractionEvidence[] = [];
  const probedKeys = new Set<string>();
  for (const p of params.probedInteractions ?? []) {
    const key = `${p.selectorHint}:${p.triggerLabel}`;
    probedKeys.add(key);
    visibleInteractions.push({
      elementTag: sanitizeUntrustedText(p.elementTag, 32) || 'button',
      selectorHint: sanitizeUntrustedText(p.selectorHint, 160) || 'button',
      triggerLabel: sanitizeUntrustedText(p.triggerLabel, 100) || 'control',
      interactionKind: p.interactionKind,
      probeMode: p.probeMode,
      observedOutcome: sanitizeUntrustedText(p.observedOutcome, 240),
      stateChanged: p.stateChanged,
      measurementKind: 'EXACT_DOM',
      provenance: {
        pageUrl,
        elementTag: sanitizeUntrustedText(p.elementTag, 32) || 'button',
        selectorHint: sanitizeUntrustedText(p.selectorHint, 160) || 'button',
      },
    });
  }

  for (const passive of sanitized.passiveInteractions) {
    const key = `${passive.selectorHint}:${passive.triggerLabel}`;
    if (probedKeys.has(key)) continue;
    visibleInteractions.push({
      elementTag: passive.elementTag,
      selectorHint: passive.selectorHint,
      triggerLabel: passive.triggerLabel,
      interactionKind: passive.interactionKind,
      probeMode: 'PASSIVE_CATALOG_ONLY',
      observedOutcome: passive.observedOutcome,
      stateChanged: null,
      measurementKind: 'INFERRED_PATTERN',
      provenance: {
        pageUrl,
        elementTag: passive.elementTag,
        selectorHint: passive.selectorHint,
      },
    });
  }

  // Explicit uncertainty reporting (never fabricate inaccessible facts)
  const uncertainties: UncertaintyNote[] = [];

  if (sanitized.domNodeCount < 3) {
    uncertainties.push({
      category: 'EMPTY_OR_MINIMAL_DOM',
      message: `Only ${sanitized.domNodeCount} visible DOM element(s) found on ${pageUrl}; design signals are sparse.`,
      affectedScope: pageUrl,
    });
  }

  if (sanitized.inaccessibleCrossOriginStylesheetsCount > 0) {
    uncertainties.push({
      category: 'INACCESSIBLE_CSS',
      message: `${sanitized.inaccessibleCrossOriginStylesheetsCount} stylesheet(s) restricted CSSRule enumeration (CORS/security); only rendered element computed styles were observed.`,
      affectedScope: pageUrl,
    });
  }

  const unconfirmedFonts = typography.filter((t) => t.fontStatus === 'SYSTEM_OR_UNCONFIRMED');
  if (unconfirmedFonts.length > 0) {
    uncertainties.push({
      category: 'FONT_LOADING',
      message: `${unconfirmedFonts.length} typography role(s) use system fonts or fonts not confirmed loaded in document.fonts; font-family strings reflect computed CSS declarations.`,
      affectedScope: pageUrl,
    });
  }

  const missingAltImages = mediaReferences.filter((m) => m.mediaType === 'img' && m.hasMissingAlt);
  if (missingAltImages.length > 0) {
    uncertainties.push({
      category: 'MISSING_ALT',
      message: `${missingAltImages.length} visible <img> element(s) lack an alt attribute; decorative vs informative intent is uncertain.`,
      affectedScope: pageUrl,
    });
  }

  const brokenImages = mediaReferences.filter((m) => m.mediaType === 'img' && m.loaded === false);
  if (brokenImages.length > 0) {
    uncertainties.push({
      category: 'INCOMPLETE_MEDIA',
      message: `${brokenImages.length} image reference(s) failed to finish loading or reported naturalWidth=0 at capture time.`,
      affectedScope: pageUrl,
    });
  }

  if (formControls.length > 0) {
    uncertainties.push({
      category: 'BACKEND_UNOBSERVABLE',
      message: `${formControls.length} HTML form(s) observed cleanly without reading user input values; server endpoints and validation handlers remain unobservable.`,
      affectedScope: pageUrl,
    });
  }

  const unprobedCount = visibleInteractions.filter((i) => i.probeMode === 'PASSIVE_CATALOG_ONLY').length;
  if (unprobedCount > 0) {
    uncertainties.push({
      category: 'UNPROBED_INTERACTION',
      message: `${unprobedCount} interactive trigger(s) were cataloged passively without clicking to prevent unintended navigation or state mutations.`,
      affectedScope: pageUrl,
    });
  }

  if (responsiveLayouts.length > 0) {
    uncertainties.push({
      category: 'RESPONSIVE_BREAKPOINT_GAP',
      message: `Responsive measurements cover configured viewport(s): ${responsiveLayouts.map((v) => `${v.viewport}(${v.viewportWidth}x${v.viewportHeight})`).join(', ')}; exact intermediate CSS media-query breakpoints were not extrapolated.`,
      affectedScope: pageUrl,
    });
  }

  return PageExtractedEvidenceSchema.parse({
    schemaVersion: '1.0.0',
    pageUrl,
    pageTitle: sanitized.pageTitle,
    extractedAt,
    viewportDefault: sanitized.viewportDefault ?? { width: 1280, height: 800 },
    colors,
    typography,
    spacing,
    layoutWidths,
    gridAndFlexStructures,
    headerPatterns,
    footerPatterns,
    buttons,
    formControls,
    reusableComponents,
    mediaReferences,
    responsiveLayouts,
    visibleInteractions,
    pageSections,
    uncertainties,
  });
}

/**
 * Reconciles extracted evidence across all inspected pages of a site:
 * - Consolidates dominant colors, typography hierarchy, and measured spacing scale
 * - Identifies shared components across pages consistently (`pageCount >= 2` or landmark shells)
 * - Separates page-specific sections cleanly per route
 * - Summarizes cross-viewport layout shifts and direct-vs-inferred provenance counts
 */
export function synthesizeSiteExtractedEvidence(params: {
  normalizedDomain: string;
  pages: PageExtractedEvidence[];
  viewportsTested: string[];
}): SiteExtractedEvidence {
  const { normalizedDomain, pages, viewportsTested } = params;

  const colorMap = new Map<string, ExtractedColorEvidence>();
  for (const p of pages) {
    for (const c of p.colors) {
      const key = `${c.property}:${c.hex}`;
      const existing = colorMap.get(key);
      if (existing) {
        existing.hitCount += c.hitCount;
      } else {
        colorMap.set(key, { ...c });
      }
    }
  }
  const allColors = Array.from(colorMap.values()).sort((a, b) => b.hitCount - a.hitCount);
  const totalHits = allColors.reduce((sum, c) => sum + c.hitCount, 0) || 1;
  const dominantColors = allColors.slice(0, 16).map((c) => ({
    ...c,
    frequencyPercent: Math.max(1, Math.min(100, Math.round((c.hitCount / totalHits) * 100))),
  }));

  const typoMap = new Map<string, ExtractedTypographyEvidence>();
  for (const p of pages) {
    for (const t of p.typography) {
      const key = `${t.role}:${t.fontFamily}:${t.fontSize}:${t.fontWeight}`;
      if (!typoMap.has(key)) {
        typoMap.set(key, t);
      }
    }
  }

  const spacingMap = new Map<string, ExtractedSpacingEvidence>();
  for (const p of pages) {
    for (const s of p.spacing) {
      const key = `${s.property}:${s.value}`;
      if (!spacingMap.has(key)) {
        spacingMap.set(key, s);
      }
    }
  }
  const spacingScale = Array.from(spacingMap.values()).sort(
    (a, b) => (a.valuePx ?? 9999) - (b.valuePx ?? 9999)
  );

  const layoutWidths: LayoutWidthEvidence[] = [];
  const lwSeen = new Set<string>();
  const gridAndFlexStructures: GridFlexStructureEvidence[] = [];
  const gfSeen = new Set<string>();
  const headerPatterns: HeaderNavPattern[] = [];
  const hpSeen = new Set<string>();
  const footerPatterns: FooterPattern[] = [];
  const fpSeen = new Set<string>();
  const buttons: ButtonControlEvidence[] = [];
  const btnSeen = new Set<string>();
  const formControls: FormEvidence[] = [];
  const formSeen = new Set<string>();
  const mediaReferences: MediaReferenceEvidence[] = [];
  const mediaSeen = new Set<string>();
  const reusableComponents: ReusableVisualComponent[] = [];
  const reusableSeen = new Set<string>();
  const visibleInteractions: VisibleInteractionEvidence[] = [];
  const intSeen = new Set<string>();

  for (const p of pages) {
    for (const lw of p.layoutWidths) {
      const key = `${lw.elementTag}:${lw.cssMaxWidth}:${lw.renderedWidthPx}`;
      if (!lwSeen.has(key) && layoutWidths.length < 30) {
        lwSeen.add(key);
        layoutWidths.push(lw);
      }
    }
    for (const gf of p.gridAndFlexStructures) {
      const key = `${p.pageUrl}:${gf.display}:${gf.selectorHint}`;
      if (!gfSeen.has(key) && gridAndFlexStructures.length < 40) {
        gfSeen.add(key);
        gridAndFlexStructures.push(gf);
      }
    }
    for (const hp of p.headerPatterns) {
      const key = `${hp.selectorHint}:${hp.navLinkCount}`;
      if (!hpSeen.has(key) && headerPatterns.length < 10) {
        hpSeen.add(key);
        headerPatterns.push(hp);
      }
    }
    for (const fp of p.footerPatterns) {
      const key = `${fp.selectorHint}:${fp.linkCount}`;
      if (!fpSeen.has(key) && footerPatterns.length < 8) {
        fpSeen.add(key);
        footerPatterns.push(fp);
      }
    }
    for (const b of p.buttons) {
      const key = `${b.label}:${b.backgroundColor}:${b.variantEstimate}`;
      if (!btnSeen.has(key) && buttons.length < 40) {
        btnSeen.add(key);
        buttons.push(b);
      }
    }
    for (const f of p.formControls) {
      const key = `${p.pageUrl}:${f.formSelectorHint}`;
      if (!formSeen.has(key) && formControls.length < 25) {
        formSeen.add(key);
        formControls.push(f);
      }
    }
    for (const m of p.mediaReferences) {
      const key = `${m.mediaType}:${m.src || m.provenance.selectorHint}`;
      if (!mediaSeen.has(key) && mediaReferences.length < 50) {
        mediaSeen.add(key);
        mediaReferences.push(m);
      }
    }
    for (const rc of p.reusableComponents) {
      const key = `${p.pageUrl}:${rc.componentSignature}`;
      if (!reusableSeen.has(key) && reusableComponents.length < 40) {
        reusableSeen.add(key);
        reusableComponents.push(rc);
      }
    }
    for (const vi of p.visibleInteractions) {
      const key = `${vi.probeMode}:${vi.selectorHint}:${vi.triggerLabel}`;
      if (!intSeen.has(key) && visibleInteractions.length < 50) {
        intSeen.add(key);
        visibleInteractions.push(vi);
      }
    }
  }

  // Responsive comparison across tested viewports
  const byViewport: Array<{
    viewport: string;
    pageUrl: string;
    layout: ResponsiveViewportLayout;
  }> = [];
  const observedShifts: string[] = [];

  for (const p of pages) {
    for (const vpLayout of p.responsiveLayouts) {
      byViewport.push({
        viewport: vpLayout.viewport,
        pageUrl: p.pageUrl,
        layout: vpLayout,
      });
    }
    if (p.responsiveLayouts.length >= 2) {
      const desktopVp = p.responsiveLayouts.find((v) => v.viewport === 'desktop') ?? p.responsiveLayouts[0];
      const mobileVp = p.responsiveLayouts.find((v) => v.viewport === 'mobile') ?? p.responsiveLayouts[p.responsiveLayouts.length - 1];
      if (desktopVp && mobileVp && desktopVp.viewport !== mobileVp.viewport) {
        if (desktopVp.gridColumnSignatures[0] !== mobileVp.gridColumnSignatures[0]) {
          observedShifts.push(
            `${p.pageUrl}: Grid layout shifts between ${desktopVp.viewport} [${desktopVp.gridColumnSignatures[0] ?? 'none'}] and ${mobileVp.viewport} [${mobileVp.gridColumnSignatures[0] ?? 'none'}]`
          );
        }
        if (desktopVp.h1FontSize && mobileVp.h1FontSize && desktopVp.h1FontSize !== mobileVp.h1FontSize) {
          observedShifts.push(
            `${p.pageUrl}: Heading H1 size shifts from ${desktopVp.h1FontSize} (${desktopVp.viewport}) to ${mobileVp.h1FontSize} (${mobileVp.viewport})`
          );
        }
        if (!desktopVp.mobileToggleVisible && mobileVp.mobileToggleVisible) {
          observedShifts.push(
            `${p.pageUrl}: Mobile navigation toggle becomes visible at ${mobileVp.viewport} (${mobileVp.viewportWidth}px)`
          );
        }
        if (mobileVp.hasHorizontalOverflow) {
          observedShifts.push(
            `${p.pageUrl}: Horizontal overflow detected at ${mobileVp.viewport} (scrollWidth=${mobileVp.documentScrollWidth}px > ${mobileVp.viewportWidth}px)`
          );
        }
      }
    }
  }

  // Consistently identify shared components across pages vs page-specific sections
  const sharedAcc = new Map<
    string,
    {
      componentName: string;
      componentSignature: string;
      patternKind: string;
      pagesPresent: Set<string>;
      classification: 'EXACT_DOM' | 'INFERRED_PATTERN';
      provenanceList: EvidenceProvenance[];
    }
  >();

  for (const p of pages) {
    for (const rc of p.reusableComponents) {
      const key = rc.componentSignature;
      const existing = sharedAcc.get(key) ?? {
        componentName: rc.componentName,
        componentSignature: rc.componentSignature,
        patternKind: rc.patternKind,
        pagesPresent: new Set<string>(),
        classification: rc.classification,
        provenanceList: [],
      };
      existing.pagesPresent.add(p.pageUrl);
      if (
        !existing.provenanceList.some(
          (pr) => pr.pageUrl === rc.provenance.pageUrl && pr.selectorHint === rc.provenance.selectorHint
        )
      ) {
        existing.provenanceList.push(rc.provenance);
      }
      sharedAcc.set(key, existing);
    }
  }

  // Also check recurring page sections across pages by signature
  const sectionPageFreq = new Map<string, Set<string>>();
  for (const p of pages) {
    for (const sec of p.pageSections) {
      const set = sectionPageFreq.get(sec.componentSignature) ?? new Set<string>();
      set.add(p.pageUrl);
      sectionPageFreq.set(sec.componentSignature, set);
    }
  }

  const sharedComponents: SharedComponentCrossPage[] = Array.from(sharedAcc.values())
    .filter((item) => {
      if (pages.length >= 2) {
        return item.pagesPresent.size >= 2;
      }
      return item.patternKind === 'header_nav' || item.patternKind === 'footer';
    })
    .sort((a, b) => b.pagesPresent.size - a.pagesPresent.size)
    .map((item) => ({
      componentName: item.componentName,
      componentSignature: item.componentSignature,
      patternKind: item.patternKind,
      pageCount: item.pagesPresent.size,
      totalPagesInspected: pages.length,
      consistencyScore:
        pages.length > 0
          ? Math.round((item.pagesPresent.size / pages.length) * 100) / 100
          : 1,
      pagesPresent: Array.from(item.pagesPresent),
      classification: item.classification,
      provenanceList: item.provenanceList,
    }));

  const sharedSignatures = new Set(sharedComponents.map((sc) => sc.componentSignature));

  const pageSpecificSections = pages.map((p) => ({
    pageUrl: p.pageUrl,
    pageTitle: p.pageTitle,
    sections: p.pageSections.filter((sec) => {
      const freq = sectionPageFreq.get(sec.componentSignature)?.size ?? 1;
      const isGlobalShell =
        sec.elementTag === 'header' ||
        sec.elementTag === 'footer' ||
        sec.elementTag === 'nav' ||
        sharedSignatures.has(sec.componentSignature);
      if (pages.length >= 2 && freq >= 2 && isGlobalShell) {
        return false;
      }
      if (pages.length === 1 && (sec.elementTag === 'header' || sec.elementTag === 'footer')) {
        return false;
      }
      return true;
    }),
  }));

  // Count measurement kinds across all extracted items cleanly
  const allItems: Array<{ measurementKind?: string; classification?: string }> = [
    ...dominantColors,
    ...Array.from(typoMap.values()),
    ...spacingScale,
    ...layoutWidths,
    ...gridAndFlexStructures,
    ...headerPatterns,
    ...footerPatterns,
    ...buttons,
    ...formControls,
    ...mediaReferences,
    ...visibleInteractions,
    ...reusableComponents,
    ...pageSpecificSections.flatMap((ps) => ps.sections),
    ...byViewport.map((v) => v.layout),
  ];

  let exactComputedCount = 0;
  let exactDomCount = 0;
  let derivedEstimateCount = 0;
  let inferredPatternCount = 0;

  for (const item of allItems) {
    const kind = item.measurementKind ?? item.classification;
    if (kind === 'EXACT_COMPUTED') exactComputedCount += 1;
    else if (kind === 'EXACT_DOM') exactDomCount += 1;
    else if (kind === 'DERIVED_ESTIMATE') derivedEstimateCount += 1;
    else if (kind === 'INFERRED_PATTERN') inferredPatternCount += 1;
  }

  // Derive normalized scale stops & semantic roles also count as derived estimates
  derivedEstimateCount +=
    dominantColors.length + buttons.length + footerPatterns.length + mediaReferences.length;

  const uncertaintySeen = new Set<string>();
  const uncertainties: UncertaintyNote[] = [];
  for (const p of pages) {
    for (const u of p.uncertainties) {
      const key = `${u.category}:${u.affectedScope}:${u.message}`;
      if (!uncertaintySeen.has(key)) {
        uncertaintySeen.add(key);
        uncertainties.push(u);
      }
    }
  }

  return SiteExtractedEvidenceSchema.parse({
    schemaVersion: '1.0.0',
    normalizedDomain,
    pageCount: pages.length,
    viewportsTested,
    dominantColors,
    typographyHierarchy: Array.from(typoMap.values()),
    spacingScale,
    layoutWidths,
    gridAndFlexStructures,
    headerPatterns,
    footerPatterns,
    buttons,
    formControls,
    reusableComponents,
    mediaReferences,
    responsiveComparison: {
      viewportsTested,
      byViewport,
      observedShifts,
    },
    visibleInteractions,
    sharedComponents,
    pageSpecificSections,
    directVsInferredManifest: {
      exactComputedCount,
      exactDomCount,
      derivedEstimateCount,
      inferredPatternCount,
      unobservableBoundaries: [
        'Original source code modules (TSX/CSS/Tailwind files) are never inferred or reconstructed as exact source.',
        'Cross-origin stylesheets and inactive hover/focus/media CSS rules are excluded when restricted by browser security or unrendered.',
        'Backend API handlers, database queries, and server-side form validation behavior are not observable from the browser DOM.',
        'Hidden elements (display:none, visibility:hidden, aria-hidden=true) and auth-protected content were excluded.',
      ],
    },
    uncertainties,
  });
}

const UNSAFE_INTERACTION_LABEL_REGEX =
  /login|log-in|signin|sign-in|signout|sign-out|logout|register|signup|buy|purchase|checkout|pay|delete|remove|cancel|unsubscribe|submit/i;

/**
 * Safely probes up to 4 read-only UI disclosure/tab controls after screenshots
 * are captured. Never clicks navigation anchors, forms, or destructive controls.
 */
export async function probePlaywrightSafeInteractions(
  page: Page
): Promise<ProbedInteractionResult[]> {
  const results: ProbedInteractionResult[] = [];
  const beforeUrl = page.url();

  try {
    const candidates = await page.evaluate(() => {
      const items: Array<{
        probeId: string;
        kind: 'disclosure' | 'tab' | 'accordion';
        tag: string;
        label: string;
        selectorHint: string;
        controlsId: string | null;
      }> = [];

      const pick = (selector: string, kind: 'disclosure' | 'tab' | 'accordion') => {
        document.querySelectorAll(selector).forEach((el, idx) => {
          if (items.length >= 6) return;
          const st = window.getComputedStyle(el);
          if (st.display === 'none' || st.visibility === 'hidden') return;
          if (el.closest('form')) return;
          const tag = el.tagName.toLowerCase();
          if (tag === 'a') return;
          const label = (el.textContent || el.getAttribute('aria-label') || '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 80);
          el.setAttribute('data-riq-probe-id', `${kind}-${idx}`);
          items.push({
            probeId: `${kind}-${idx}`,
            kind,
            tag,
            label: label || tag,
            selectorHint: `${tag}${el.id ? '#' + el.id : ''}`,
            controlsId: el.getAttribute('aria-controls') || null,
          });
        });
      };

      pick('details > summary', 'disclosure');
      pick('[role="tablist"] [role="tab"]:not([disabled])', 'tab');
      pick('button[aria-expanded][aria-controls]:not([disabled])', 'accordion');
      return items;
    });

    for (const c of candidates.slice(0, 4)) {
      if (UNSAFE_INTERACTION_LABEL_REGEX.test(c.label)) continue;
      if (page.url() !== beforeUrl) break;

      const locator = page.locator(`[data-riq-probe-id="${c.probeId}"]`).first();
      const visible = await locator.isVisible().catch(() => false);
      if (!visible) continue;

      const readState = async () =>
        locator.evaluate((el, controlsId) => {
          const details = el.closest('details');
          const target = controlsId ? document.getElementById(controlsId) : null;
          return {
            ariaExpanded: el.getAttribute('aria-expanded'),
            ariaSelected: el.getAttribute('aria-selected'),
            detailsOpen: details ? details.hasAttribute('open') : null,
            targetHidden: target
              ? window.getComputedStyle(target).display === 'none' || target.hasAttribute('hidden')
              : null,
          };
        }, c.controlsId);

      const beforeState = await readState();
      await locator.click({ timeout: 500 }).catch(() => {});
      const afterState = await readState();

      const changedParts: string[] = [];
      if (beforeState.ariaExpanded !== afterState.ariaExpanded) {
        changedParts.push(`aria-expanded: ${beforeState.ariaExpanded} -> ${afterState.ariaExpanded}`);
      }
      if (beforeState.ariaSelected !== afterState.ariaSelected) {
        changedParts.push(`aria-selected: ${beforeState.ariaSelected} -> ${afterState.ariaSelected}`);
      }
      if (beforeState.detailsOpen !== afterState.detailsOpen) {
        changedParts.push(`details.open: ${beforeState.detailsOpen} -> ${afterState.detailsOpen}`);
      }
      if (beforeState.targetHidden !== afterState.targetHidden) {
        changedParts.push(
          `controlledPanelHidden: ${beforeState.targetHidden} -> ${afterState.targetHidden}`
        );
      }

      results.push({
        elementTag: c.tag,
        selectorHint: c.selectorHint,
        triggerLabel: c.label,
        interactionKind: c.kind,
        probeMode: 'SAFE_STATE_PROBED',
        stateChanged: changedParts.length > 0,
        observedOutcome:
          changedParts.length > 0
            ? `Observed state change: ${changedParts.join('; ')}`
            : 'Clicked read-only control; no observable DOM state attribute changed.',
      });
    }
  } catch {
    // Non-fatal guard
  }

  return results;
}
