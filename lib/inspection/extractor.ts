import type {
  ColorSwatch,
  DomNodeSummary,
  SpacingMetric,
  TypographyToken,
} from '@/lib/analysis/types';
import type { DynamicNavigationSignals, ExtractedLinkCandidate } from './discovery';
import {
  MAX_SAMPLE_TEXT_CHARS,
  sanitizeMetaTags,
  sanitizePublicUrl,
  sanitizeUntrustedText,
} from './sanitizer';

export interface RawColorObservation {
  hex: string;
  rgb?: string;
  usage: string;
  property: 'background-color' | 'color' | 'border-color';
  hitCount: number;
  frequencyPercent: number;
  elementTag: string;
  selectorHint: string;
}

export interface RawTypographyObservation extends TypographyToken {
  letterSpacing?: string;
  elementTag: string;
  selectorHint: string;
  fontLoaded: boolean;
}

export interface RawSpacingObservation extends SpacingMetric {
  property: string;
  valuePx: number | null;
  elementTag: string;
  selectorHint: string;
}

export interface RawLayoutWidthObservation {
  elementTag: string;
  selectorHint: string;
  renderedWidthPx: number;
  cssMaxWidth: string;
  isFullBleedEstimate: boolean;
}

export interface RawGridFlexObservation {
  display: 'grid' | 'inline-grid' | 'flex' | 'inline-flex';
  elementTag: string;
  selectorHint: string;
  childCount: number;
  gridTemplateColumns: string | null;
  trackCountEstimate: number | null;
  flexDirection: string | null;
  flexWrap: string | null;
  justifyContent: string | null;
  alignItems: string | null;
  gap: string | null;
  boundingBox: { width: number; height: number };
}

export interface RawHeaderNavObservation {
  elementTag: string;
  selectorHint: string;
  position: string;
  widthPx: number;
  heightPx: number;
  navLinkCount: number;
  navLinks: Array<{ label: string; href: string }>;
  hasSearchControl: boolean;
  hasMobileToggleCue: boolean;
}

export interface RawFooterObservation {
  elementTag: string;
  selectorHint: string;
  widthPx: number;
  heightPx: number;
  columnCountEstimate: number;
  linkCount: number;
  hasFormOrNewsletter: boolean;
  copyrightTextPreview: string | null;
}

export interface RawButtonObservation {
  label: string;
  elementTag: string;
  typeAttr: string | null;
  selectorHint: string;
  backgroundColor: string | null;
  color: string | null;
  borderColor: string | null;
  borderRadius: string | null;
  padding: string | null;
  fontSize: string | null;
  disabled: boolean;
  variantEstimate: 'primary' | 'secondary' | 'ghost' | 'uncertain';
}

export interface RawFormControlObservation {
  controlTag: string;
  inputType: string;
  labelText: string | null;
  placeholder: string | null;
  required: boolean;
  nameAttr: string | null;
}

export interface RawFormObservation {
  formSelectorHint: string;
  methodAttribute: string | null;
  actionAttributePresent: boolean;
  submitButtonLabel: string | null;
  controls: RawFormControlObservation[];
}

export interface RawMediaObservation {
  mediaType: 'img' | 'svg' | 'video';
  src: string | null;
  alt: string | null;
  hasMissingAlt: boolean;
  renderedWidthPx: number;
  renderedHeightPx: number;
  naturalWidthPx: number | null;
  naturalHeightPx: number | null;
  loaded: boolean | null;
  loadingAttr: string | null;
  elementTag: string;
  selectorHint: string;
}

export interface RawReusablePatternObservation {
  componentName: string;
  patternKind:
    | 'header_nav'
    | 'footer'
    | 'card_grid'
    | 'data_table'
    | 'form_section'
    | 'tab_group'
    | 'accordion_disclosure'
    | 'dialog_modal'
    | 'hero_banner'
    | 'generic_repeated_block';
  repeatCount: number;
  classification: 'EXACT_DOM' | 'INFERRED_PATTERN';
  confidence: 'HIGH' | 'MEDIUM' | 'LOW';
  description: string;
  componentSignature: string;
  elementTag: string;
  selectorHint: string;
}

export interface RawPageSectionObservation {
  sectionKey: string;
  elementTag: string;
  selectorHint: string;
  headingText: string | null;
  sectionRoleEstimate: string;
  childCount: number;
  boundingBox: { width: number; height: number };
  componentSignature: string;
}

export interface RawPassiveInteractionCandidate {
  elementTag: string;
  selectorHint: string;
  triggerLabel: string;
  interactionKind:
    | 'disclosure'
    | 'tab'
    | 'accordion'
    | 'focusable'
    | 'link_or_form'
    | 'uncertain';
  observedOutcome: string;
}

export interface RawResponsiveViewportSnapshot {
  viewport: string;
  viewportWidth: number;
  viewportHeight: number;
  documentScrollWidth: number;
  documentScrollHeight: number;
  hasHorizontalOverflow: boolean;
  h1FontSize: string | null;
  headerHeightPx: number | null;
  headerNavLinkVisibleCount: number;
  mainWidthPx: number | null;
  gridColumnSignatures: string[];
  mobileToggleVisible: boolean;
}

export interface RawBrowserExtraction {
  pageTitle: string;
  meta: Record<string, string>;
  viewportDefault?: { width: number; height: number };
  scrollHeight: number;
  domNodeCount: number;
  domOutline: DomNodeSummary[];
  typography: TypographyToken[];
  colors: ColorSwatch[];
  spacing: SpacingMetric[];
  colorDetails?: RawColorObservation[];
  typographyDetails?: RawTypographyObservation[];
  spacingDetails?: RawSpacingObservation[];
  layoutWidths?: RawLayoutWidthObservation[];
  gridAndFlexStructures?: RawGridFlexObservation[];
  headerPatterns?: RawHeaderNavObservation[];
  footerPatterns?: RawFooterObservation[];
  buttons?: RawButtonObservation[];
  formControls?: RawFormObservation[];
  mediaReferences?: RawMediaObservation[];
  reusablePatterns?: RawReusablePatternObservation[];
  pageSections?: RawPageSectionObservation[];
  passiveInteractions?: RawPassiveInteractionCandidate[];
  inaccessibleCrossOriginStylesheetsCount?: number;
  detectedComponents: string[];
  links: string[];
  linkCandidates?: ExtractedLinkCandidate[];
  dynamicSignals?: DynamicNavigationSignals;
  hasPasswordInput: boolean;
  hasCaptchaWidget: boolean;
  bodyTextSnippet: string;
}

export interface SanitizedBrowserExtraction extends RawBrowserExtraction {
  finalUrl: string;
  linkCandidates: ExtractedLinkCandidate[];
  dynamicSignals: DynamicNavigationSignals;
  colorDetails: RawColorObservation[];
  typographyDetails: RawTypographyObservation[];
  spacingDetails: RawSpacingObservation[];
  layoutWidths: RawLayoutWidthObservation[];
  gridAndFlexStructures: RawGridFlexObservation[];
  headerPatterns: RawHeaderNavObservation[];
  footerPatterns: RawFooterObservation[];
  buttons: RawButtonObservation[];
  formControls: RawFormObservation[];
  mediaReferences: RawMediaObservation[];
  reusablePatterns: RawReusablePatternObservation[];
  pageSections: RawPageSectionObservation[];
  passiveInteractions: RawPassiveInteractionCandidate[];
  inaccessibleCrossOriginStylesheetsCount: number;
}

/**
 * Self-contained browser-context DOM & computed-style extraction script.
 * Executes inside page.evaluate() with strict depth/node caps and zero access
 * to cookies, localStorage, sessionStorage, or password/form input values.
 */
export function browserEvaluateDomScript(limits: {
  maxDepth: number;
  maxNodes: number;
  maxTextChars: number;
}): RawBrowserExtraction {
  const MAX_DEPTH = limits.maxDepth;
  const MAX_NODES = limits.maxNodes;
  const IGNORED_TAGS = new Set([
    'SCRIPT',
    'NOSCRIPT',
    'STYLE',
    'OBJECT',
    'EMBED',
    'IFRAME',
    'TEMPLATE',
  ]);
  const LANDMARK_TAGS = new Set([
    'HEADER',
    'NAV',
    'MAIN',
    'SECTION',
    'ARTICLE',
    'ASIDE',
    'FOOTER',
    'H1',
    'H2',
    'H3',
    'TABLE',
    'FORM',
  ]);

  const toHex = (rgb: string): string | null => {
    const match = rgb.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/i);
    if (!match) return null;
    if (match[4] !== undefined && Number.parseFloat(match[4]) === 0) return null;
    const r = Number.parseInt(match[1], 10).toString(16).padStart(2, '0');
    const g = Number.parseInt(match[2], 10).toString(16).padStart(2, '0');
    const b = Number.parseInt(match[3], 10).toString(16).padStart(2, '0');
    return `#${r}${g}${b}`.toUpperCase();
  };

  const parsePx = (raw: string | null | undefined): number | null => {
    if (!raw || typeof raw !== 'string') return null;
    const m = raw.trim().match(/^(-?\d+(?:\.\d+)?)px$/i);
    return m ? Math.round(Number.parseFloat(m[1]) * 100) / 100 : null;
  };

  const makeSelectorHint = (el: Element): string => {
    const tag = el.tagName.toLowerCase();
    const id = el.id ? `#${el.id.trim().slice(0, 32)}` : '';
    const rawClass =
      typeof el.className === 'string'
        ? el.className
            .trim()
            .split(/\s+/)
            .filter(Boolean)
            .slice(0, 2)
            .map((c) => `.${c.slice(0, 24)}`)
            .join('')
        : '';
    const role = !id && !rawClass && el.getAttribute('role') ? `[role="${el.getAttribute('role')}"]` : '';
    return `${tag}${id}${rawClass}${role}`.slice(0, 120);
  };

  const isVisibleElement = (el: Element, style: CSSStyleDeclaration): boolean => {
    if (el.getAttribute('aria-hidden') === 'true') return false;
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    if (style.opacity === '0') return false;
    return true;
  };

  const countCssTracks = (template: string): number | null => {
    if (!template || template === 'none') return null;
    const parts = template.trim().split(/\s+/).filter(Boolean);
    return parts.length > 0 ? parts.length : null;
  };

  const meta: Record<string, string> = {};
  if (document.documentElement?.lang) {
    meta.lang = document.documentElement.lang;
  }
  if (document.characterSet) {
    meta.charset = document.characterSet;
  }
  const canonical = document.querySelector('link[rel="canonical"]')?.getAttribute('href');
  if (canonical) {
    meta.canonical = canonical;
  }
  document.querySelectorAll('meta').forEach((el) => {
    const key = el.getAttribute('name') || el.getAttribute('property') || '';
    const content = el.getAttribute('content') || '';
    if (key && content) {
      meta[key.toLowerCase()] = content.slice(0, 500);
    }
  });

  // Check whether any linked stylesheets restrict CSSRule inspection (recorded transparently as uncertainty)
  let inaccessibleCrossOriginStylesheetsCount = 0;
  try {
    for (const sheet of Array.from(document.styleSheets || [])) {
      try {
        void sheet.cssRules;
      } catch {
        inaccessibleCrossOriginStylesheetsCount += 1;
      }
    }
  } catch {
    // Ignore restricted styleSheets access
  }

  const domOutline: DomNodeSummary[] = [];
  const colorTracker = new Map<
    string,
    {
      hex: string;
      rgb: string;
      usage: string;
      property: 'background-color' | 'color' | 'border-color';
      hitCount: number;
      elementTag: string;
      selectorHint: string;
    }
  >();

  const spacing: SpacingMetric[] = [];
  const spacingDetails: RawSpacingObservation[] = [];
  const spacingSeen = new Set<string>();
  const layoutWidths: RawLayoutWidthObservation[] = [];
  const layoutWidthSeen = new Set<string>();
  const gridAndFlexStructures: RawGridFlexObservation[] = [];
  const componentSet = new Set<string>();
  const reusablePatterns: RawReusablePatternObservation[] = [];
  const reusablePatternSeen = new Set<string>();
  const pageSections: RawPageSectionObservation[] = [];
  const sectionSeen = new Set<string>();

  let nodeCount = 0;
  let totalTextChars = 0;
  const body = document.body;
  const viewportWidth = window.innerWidth || 1280;
  const viewportHeight = window.innerHeight || 800;

  if (body) {
    const stack: Array<{ el: Element; depth: number }> = [{ el: body, depth: 0 }];

    while (stack.length > 0 && nodeCount < MAX_NODES) {
      const current = stack.pop()!;
      const el = current.el;
      if (IGNORED_TAGS.has(el.tagName)) continue;

      const style = window.getComputedStyle(el);
      if (!isVisibleElement(el, style)) continue;

      nodeCount += 1;
      const tagLower = el.tagName.toLowerCase();
      const selectorHint = makeSelectorHint(el);
      const rect = el.getBoundingClientRect();

      // Track background, foreground text, and visible border colors
      const recordColor = (
        rawCssColor: string,
        property: 'background-color' | 'color' | 'border-color',
        usageLabel: string
      ) => {
        const hex = toHex(rawCssColor);
        if (!hex) return;
        const mapKey = `${property}:${hex}`;
        const existing = colorTracker.get(mapKey);
        if (existing) {
          existing.hitCount += 1;
        } else {
          colorTracker.set(mapKey, {
            hex,
            rgb: rawCssColor.slice(0, 40),
            usage: usageLabel,
            property,
            hitCount: 1,
            elementTag: tagLower,
            selectorHint,
          });
        }
      };

      recordColor(style.backgroundColor, 'background-color', `Background (${tagLower})`);
      recordColor(style.color, 'color', `Text (${tagLower})`);
      if (style.borderTopWidth && style.borderTopWidth !== '0px') {
        recordColor(style.borderTopColor, 'border-color', `Border (${tagLower})`);
      }

      if (LANDMARK_TAGS.has(el.tagName) && domOutline.length < 40) {
        const textPreview =
          totalTextChars < limits.maxTextChars
            ? (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80)
            : '';
        totalTextChars += textPreview.length;
        const ariaLabel = el.getAttribute('aria-label') || '';
        domOutline.push({
          tag: tagLower,
          role: el.getAttribute('role') || undefined,
          label: ariaLabel || textPreview || tagLower,
          childrenCount: el.children.length,
          depth: current.depth,
        });
      }

      if (el.tagName === 'HEADER' || el.tagName === 'NAV') componentSet.add('HeaderNav');
      if (el.tagName === 'FOOTER') componentSet.add('Footer');
      if (el.tagName === 'TABLE') componentSet.add('DataTable');
      if (el.tagName === 'FORM') componentSet.add('FormSection');
      if ((style.display === 'grid' || style.display === 'inline-grid') && el.children.length >= 2) {
        componentSet.add('GridSection');
      }

      // Extract spacing metrics (padding, margin, gaps) from layout elements
      const isLayoutTag =
        el.tagName === 'BODY' ||
        el.tagName === 'MAIN' ||
        el.tagName === 'SECTION' ||
        el.tagName === 'HEADER' ||
        el.tagName === 'FOOTER' ||
        el.tagName === 'ARTICLE' ||
        el.tagName === 'NAV' ||
        style.display === 'grid' ||
        style.display === 'flex';

      if (isLayoutTag && spacingDetails.length < 30) {
        const propsToCheck: Array<{ prop: string; tokenPrefix: string; val: string }> = [
          { prop: 'padding-top', tokenPrefix: 'pad-y', val: style.paddingTop },
          { prop: 'padding-left', tokenPrefix: 'pad-x', val: style.paddingLeft },
          { prop: 'margin-bottom', tokenPrefix: 'margin-y', val: style.marginBottom },
          { prop: 'gap', tokenPrefix: 'layout-gap', val: style.gap },
        ];
        for (const p of propsToCheck) {
          if (!p.val || p.val === '0px' || p.val === 'normal') continue;
          const uniqueKey = `${p.prop}:${p.val}:${tagLower}`;
          if (spacingSeen.has(uniqueKey)) continue;
          spacingSeen.add(uniqueKey);
          spacingDetails.push({
            token: `${p.tokenPrefix}-${tagLower}-${spacingDetails.length + 1}`,
            property: p.prop,
            value: p.val,
            valuePx: parsePx(p.val),
            context: tagLower,
            elementTag: tagLower,
            selectorHint,
          });
          if (spacing.length < 12) {
            spacing.push({
              token: `${p.tokenPrefix}-${spacing.length + 1}`,
              value: p.val,
              context: tagLower,
            });
          }
        }
      }

      // Measure layout container widths
      if (
        (el.tagName === 'HEADER' ||
          el.tagName === 'NAV' ||
          el.tagName === 'MAIN' ||
          el.tagName === 'SECTION' ||
          el.tagName === 'FOOTER' ||
          style.maxWidth !== 'none') &&
        layoutWidths.length < 15 &&
        rect.width > 0
      ) {
        const widthKey = `${selectorHint}:${Math.round(rect.width)}:${style.maxWidth}`;
        if (!layoutWidthSeen.has(widthKey)) {
          layoutWidthSeen.add(widthKey);
          layoutWidths.push({
            elementTag: tagLower,
            selectorHint,
            renderedWidthPx: Math.round(rect.width),
            cssMaxWidth: style.maxWidth || 'none',
            isFullBleedEstimate: Math.round(rect.width) >= viewportWidth - 2,
          });
          if (style.maxWidth && style.maxWidth !== 'none' && spacing.length < 14) {
            const mwKey = `max-width:${style.maxWidth}`;
            if (!spacingSeen.has(mwKey)) {
              spacingSeen.add(mwKey);
              spacing.push({
                token: 'container-max-width',
                value: style.maxWidth,
                context: tagLower,
              });
            }
          }
        }
      }

      // Extract Grid and Flexbox containers
      if (
        (style.display === 'grid' ||
          style.display === 'inline-grid' ||
          style.display === 'flex' ||
          style.display === 'inline-flex') &&
        el.children.length >= 1 &&
        gridAndFlexStructures.length < 25
      ) {
        const displayType = style.display as RawGridFlexObservation['display'];
        const isGrid = displayType.includes('grid');
        const templateCols = isGrid ? style.gridTemplateColumns || null : null;
        gridAndFlexStructures.push({
          display: displayType,
          elementTag: tagLower,
          selectorHint,
          childCount: el.children.length,
          gridTemplateColumns: templateCols,
          trackCountEstimate: templateCols ? countCssTracks(templateCols) : null,
          flexDirection: !isGrid ? style.flexDirection || null : null,
          flexWrap: !isGrid ? style.flexWrap || null : null,
          justifyContent: style.justifyContent || null,
          alignItems: style.alignItems || null,
          gap: style.gap && style.gap !== 'normal' ? style.gap : null,
          boundingBox: {
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          },
        });

        // Detect repeated card/item sibling patterns inside Grid or Flex containers
        if (el.children.length >= 2) {
          const childSignatures = Array.from(el.children).map((child) => {
            const childTags = Array.from(child.children)
              .slice(0, 4)
              .map((gc) => gc.tagName.toLowerCase())
              .join('+');
            return `${child.tagName.toLowerCase()}[${childTags}]`;
          });
          const sigCounts = new Map<string, number>();
          for (const cs of childSignatures) {
            sigCounts.set(cs, (sigCounts.get(cs) ?? 0) + 1);
          }
          for (const [sig, cnt] of Array.from(sigCounts.entries())) {
            if (cnt >= 2 && reusablePatterns.length < 20) {
              const pKey = `card_grid:${sig}`;
              if (!reusablePatternSeen.has(pKey)) {
                reusablePatternSeen.add(pKey);
                componentSet.add('RepeatedCardGroup');
                reusablePatterns.push({
                  componentName: 'RepeatedCardGroup',
                  patternKind: 'card_grid',
                  repeatCount: cnt,
                  classification: 'INFERRED_PATTERN',
                  confidence: cnt >= 3 ? 'HIGH' : 'MEDIUM',
                  description: `${cnt} structurally similar sibling items (${sig}) inside a ${displayType} container`,
                  componentSignature: `card_grid:${sig}`,
                  elementTag: tagLower,
                  selectorHint,
                });
              }
            }
          }
        }
      }

      // Capture page section bands for cross-page shared vs page-specific detection
      if (
        (el.tagName === 'HEADER' ||
          el.tagName === 'NAV' ||
          el.tagName === 'FOOTER' ||
          el.tagName === 'SECTION' ||
          el.tagName === 'ARTICLE' ||
          el.tagName === 'ASIDE' ||
          (el.tagName === 'MAIN' && current.depth <= 2)) &&
        pageSections.length < 25
      ) {
        const headingEl = el.querySelector('h1, h2, h3');
        const headingText = headingEl
          ? (headingEl.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 100)
          : null;
        const linkCount = el.querySelectorAll('a[href]').length;
        const formCount = el.querySelectorAll('form').length;
        const sectionRole =
          el.tagName === 'HEADER' || el.tagName === 'NAV'
            ? 'Navigation / Site Header'
            : el.tagName === 'FOOTER'
            ? 'Site Footer'
            : el.tagName === 'ASIDE'
            ? 'Sidebar / Complementary'
            : headingEl?.tagName === 'H1'
            ? 'Hero / Primary Header Band'
            : formCount > 0
            ? 'Interactive Form Band'
            : 'Content Section';
        const structuralSig =
          el.tagName === 'HEADER' || el.tagName === 'NAV'
            ? `shell:header-nav:links=${Math.min(20, linkCount)}`
            : el.tagName === 'FOOTER'
            ? `shell:footer:links=${Math.min(20, linkCount)}:forms=${formCount}`
            : `section:${tagLower}:hasH1=${headingEl?.tagName === 'H1'}:title=${(headingText || '')
                .toLowerCase()
                .replace(/[^a-z0-9]+/g, '-')
                .slice(0, 40)}`;
        const dedupeKey = `${selectorHint}:${structuralSig}`;
        if (!sectionSeen.has(dedupeKey)) {
          sectionSeen.add(dedupeKey);
          pageSections.push({
            sectionKey: `${tagLower}-${pageSections.length + 1}`,
            elementTag: tagLower,
            selectorHint,
            headingText,
            sectionRoleEstimate: sectionRole,
            childCount: el.children.length,
            boundingBox: {
              width: Math.round(rect.width),
              height: Math.round(rect.height),
            },
            componentSignature: structuralSig,
          });
        }
      }

      if (el.tagName !== 'SVG' && current.depth < MAX_DEPTH) {
        for (let i = el.children.length - 1; i >= 0; i--) {
          stack.push({ el: el.children[i], depth: current.depth + 1 });
        }
      }
    }
  }

  // Record explicit semantic component landmarks into reusablePatterns
  if (componentSet.has('HeaderNav')) {
    reusablePatterns.push({
      componentName: 'HeaderNav',
      patternKind: 'header_nav',
      repeatCount: document.querySelectorAll('header, nav').length || 1,
      classification: 'EXACT_DOM',
      confidence: 'HIGH',
      description: 'Semantic <header>/<nav> navigation landmark observed in DOM',
      componentSignature: 'landmark:header_nav',
      elementTag: document.querySelector('header, nav')?.tagName.toLowerCase() || 'header',
      selectorHint: document.querySelector('header, nav')
        ? makeSelectorHint(document.querySelector('header, nav')!)
        : 'header',
    });
  }
  if (componentSet.has('Footer')) {
    reusablePatterns.push({
      componentName: 'Footer',
      patternKind: 'footer',
      repeatCount: document.querySelectorAll('footer').length || 1,
      classification: 'EXACT_DOM',
      confidence: 'HIGH',
      description: 'Semantic <footer> landmark observed in DOM',
      componentSignature: 'landmark:footer',
      elementTag: 'footer',
      selectorHint: document.querySelector('footer')
        ? makeSelectorHint(document.querySelector('footer')!)
        : 'footer',
    });
  }
  if (document.querySelector('[role="tablist"]')) {
    componentSet.add('TabGroup');
    const tl = document.querySelector('[role="tablist"]')!;
    reusablePatterns.push({
      componentName: 'TabGroup',
      patternKind: 'tab_group',
      repeatCount: document.querySelectorAll('[role="tablist"]').length,
      classification: 'EXACT_DOM',
      confidence: 'HIGH',
      description: 'WAI-ARIA tablist navigation component',
      componentSignature: 'aria:tablist',
      elementTag: tl.tagName.toLowerCase(),
      selectorHint: makeSelectorHint(tl),
    });
  }
  if (document.querySelector('details, [aria-expanded]')) {
    componentSet.add('AccordionDisclosure');
    const acc = document.querySelector('details, [aria-expanded]')!;
    reusablePatterns.push({
      componentName: 'AccordionDisclosure',
      patternKind: 'accordion_disclosure',
      repeatCount: document.querySelectorAll('details, [aria-expanded]').length,
      classification: 'EXACT_DOM',
      confidence: 'HIGH',
      description: 'Expandable disclosure / accordion trigger pattern',
      componentSignature: 'aria:disclosure',
      elementTag: acc.tagName.toLowerCase(),
      selectorHint: makeSelectorHint(acc),
    });
  }
  if (document.querySelector('dialog, [role="dialog"]')) {
    componentSet.add('DialogModal');
    const dlg = document.querySelector('dialog, [role="dialog"]')!;
    reusablePatterns.push({
      componentName: 'DialogModal',
      patternKind: 'dialog_modal',
      repeatCount: document.querySelectorAll('dialog, [role="dialog"]').length,
      classification: 'EXACT_DOM',
      confidence: 'HIGH',
      description: 'Dialog/Modal container markup present in DOM',
      componentSignature: 'aria:dialog',
      elementTag: dlg.tagName.toLowerCase(),
      selectorHint: makeSelectorHint(dlg),
    });
  }

  // Extract representative typography hierarchy
  const typography: TypographyToken[] = [];
  const typographyDetails: RawTypographyObservation[] = [];

  const typoSelectors: Array<{ role: string; selector: string }> = [
    { role: 'Heading 1', selector: 'h1' },
    { role: 'Heading 2', selector: 'h2' },
    { role: 'Heading 3', selector: 'h3' },
    { role: 'Heading 4', selector: 'h4' },
    { role: 'Body', selector: 'p, main, body' },
    { role: 'Nav Link', selector: 'header a, nav a' },
    { role: 'Action / Button', selector: 'button, a[role="button"]' },
    { role: 'Form Label / Input', selector: 'label, input:not([type="hidden"])' },
  ];

  for (const item of typoSelectors) {
    let el: Element | null = null;
    let style: CSSStyleDeclaration | null = null;
    for (const candidate of Array.from(document.querySelectorAll(item.selector))) {
      const candidateStyle = window.getComputedStyle(candidate);
      if (isVisibleElement(candidate, candidateStyle)) {
        el = candidate;
        style = candidateStyle;
        break;
      }
    }
    if (!el || !style) continue;
    const sampleText =
      el.tagName === 'INPUT'
        ? undefined
        : (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80) || undefined;
    const primaryFont = (style.fontFamily || '').split(',')[0]?.replace(/['"]/g, '').trim();
    let fontLoaded = false;
    try {
      if (primaryFont && document.fonts && typeof document.fonts.check === 'function') {
        const systemFonts = new Set(['system-ui', 'sans-serif', 'serif', 'monospace', 'arial', 'helvetica', 'times new roman']);
        fontLoaded = !systemFonts.has(primaryFont.toLowerCase()) && document.fonts.check(`16px "${primaryFont}"`);
      }
    } catch {
      fontLoaded = false;
    }

    typography.push({
      role: item.role,
      fontFamily: style.fontFamily,
      fontSize: style.fontSize,
      fontWeight: style.fontWeight,
      lineHeight: style.lineHeight,
      sampleText,
    });
    typographyDetails.push({
      role: item.role,
      fontFamily: style.fontFamily,
      fontSize: style.fontSize,
      fontWeight: style.fontWeight,
      lineHeight: style.lineHeight,
      letterSpacing: style.letterSpacing !== 'normal' ? style.letterSpacing : undefined,
      sampleText,
      elementTag: el.tagName.toLowerCase(),
      selectorHint: makeSelectorHint(el),
      fontLoaded,
    });
  }

  // Extract Header/Nav patterns
  const headerPatterns: RawHeaderNavObservation[] = [];
  document.querySelectorAll('header, [role="banner"], nav').forEach((el) => {
    if (headerPatterns.length >= 4) return;
    // Skip <nav> nested directly inside an already-captured <header> unless top-level
    if (el.tagName === 'NAV' && el.closest('header, [role="banner"]')) return;
    const style = window.getComputedStyle(el);
    if (!isVisibleElement(el, style)) return;
    const rect = el.getBoundingClientRect();
    const navAnchors = Array.from(el.querySelectorAll('a[href]'));
    const navLinks = navAnchors.slice(0, 15).map((a) => ({
      label: (a.textContent || a.getAttribute('aria-label') || a.getAttribute('href') || 'link')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 60),
      href: ((a as HTMLAnchorElement).href || a.getAttribute('href') || '').slice(0, 400),
    }));
    const hasSearchControl = Boolean(
      el.querySelector('input[type="search"], [role="search"], input[placeholder*="search" i]')
    );
    const hasMobileToggleCue = Boolean(
      el.querySelector(
        'button[aria-expanded], button[aria-controls], button[aria-label*="menu" i], [data-nav-toggle]'
      )
    );
    headerPatterns.push({
      elementTag: el.tagName.toLowerCase(),
      selectorHint: makeSelectorHint(el),
      position: style.position || 'static',
      widthPx: Math.round(rect.width),
      heightPx: Math.round(rect.height),
      navLinkCount: navAnchors.length,
      navLinks,
      hasSearchControl,
      hasMobileToggleCue,
    });
  });

  // Extract Footer patterns
  const footerPatterns: RawFooterObservation[] = [];
  document.querySelectorAll('footer, [role="contentinfo"]').forEach((el) => {
    if (footerPatterns.length >= 3) return;
    const style = window.getComputedStyle(el);
    if (!isVisibleElement(el, style)) return;
    const rect = el.getBoundingClientRect();
    let columnCountEstimate = 1;
    let gridOrFlexChild: Element | null = null;
    if (style.display.includes('grid') || style.display.includes('flex')) {
      gridOrFlexChild = el;
    } else {
      for (const desc of Array.from(el.querySelectorAll('div, ul, section, nav'))) {
        const dst = window.getComputedStyle(desc);
        if (dst.display.includes('grid') || dst.display.includes('flex')) {
          gridOrFlexChild = desc;
          break;
        }
      }
      if (!gridOrFlexChild) gridOrFlexChild = el;
    }
    const gridStyle = window.getComputedStyle(gridOrFlexChild);
    if (gridStyle.display.includes('grid')) {
      columnCountEstimate = countCssTracks(gridStyle.gridTemplateColumns) ?? 1;
    } else if (gridStyle.display.includes('flex') && gridOrFlexChild.children.length > 1) {
      columnCountEstimate = Math.min(8, gridOrFlexChild.children.length);
    } else if (el.children.length > 1) {
      columnCountEstimate = Math.min(6, el.children.length);
    }
    const textPreview = (el.textContent || '').replace(/\s+/g, ' ').trim();
    const copyMatch = textPreview.match(/(?:©|copyright|\(c\))[^.]{0,100}/i);
    footerPatterns.push({
      elementTag: el.tagName.toLowerCase(),
      selectorHint: makeSelectorHint(el),
      widthPx: Math.round(rect.width),
      heightPx: Math.round(rect.height),
      columnCountEstimate: Math.max(1, columnCountEstimate),
      linkCount: el.querySelectorAll('a[href]').length,
      hasFormOrNewsletter: Boolean(el.querySelector('form, input[type="email"]')),
      copyrightTextPreview: copyMatch ? copyMatch[0].slice(0, 140) : null,
    });
  });

  // Extract visible Buttons & CTA controls
  const buttons: RawButtonObservation[] = [];
  const seenButtons = new Set<string>();
  document
    .querySelectorAll('button, a[role="button"], input[type="submit"], input[type="button"]')
    .forEach((el) => {
      if (buttons.length >= 25) return;
      const style = window.getComputedStyle(el);
      if (!isVisibleElement(el, style)) return;
      const label =
        el.tagName === 'INPUT'
          ? (el.getAttribute('value') || el.getAttribute('aria-label') || 'Submit').slice(0, 80)
          : (el.textContent || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 80);
      if (!label) return;
      const selectorHint = makeSelectorHint(el);
      const key = `${selectorHint}:${label}`;
      if (seenButtons.has(key)) return;
      seenButtons.add(key);

      const bgHex = toHex(style.backgroundColor);
      const fgHex = toHex(style.color);
      const borderHex =
        style.borderTopWidth && style.borderTopWidth !== '0px'
          ? toHex(style.borderTopColor)
          : null;
      const variantEstimate: RawButtonObservation['variantEstimate'] = bgHex
        ? 'primary'
        : borderHex
        ? 'secondary'
        : style.backgroundColor
        ? 'ghost'
        : 'uncertain';

      buttons.push({
        label,
        elementTag: el.tagName.toLowerCase(),
        typeAttr: el.getAttribute('type') || null,
        selectorHint,
        backgroundColor: bgHex,
        color: fgHex,
        borderColor: borderHex,
        borderRadius: style.borderRadius !== '0px' ? style.borderRadius : null,
        padding: `${style.paddingTop} ${style.paddingRight}`.slice(0, 40),
        fontSize: style.fontSize || null,
        disabled: Boolean((el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true'),
        variantEstimate,
      });
    });

  // Extract observable Forms & Controls cleanly (NEVER read input values)
  const formControls: RawFormObservation[] = [];
  document.querySelectorAll('form').forEach((formEl) => {
    if (formControls.length >= 15) return;
    const style = window.getComputedStyle(formEl);
    if (!isVisibleElement(formEl, style)) return;
    const controls: RawFormControlObservation[] = [];
    formEl.querySelectorAll('input, select, textarea').forEach((ctrl) => {
      if (controls.length >= 20) return;
      const inputType = (ctrl.getAttribute('type') || ctrl.tagName.toLowerCase()).toLowerCase();
      if (inputType === 'hidden' || inputType === 'password') return;
      const id = ctrl.getAttribute('id');
      let labelText: string | null = ctrl.getAttribute('aria-label') || null;
      if (!labelText && id) {
        const lbl = formEl.querySelector(`label[for="${CSS.escape(id)}"]`) || document.querySelector(`label[for="${CSS.escape(id)}"]`);
        if (lbl) labelText = (lbl.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80);
      }
      if (!labelText) {
        const wrappingLbl = ctrl.closest('label');
        if (wrappingLbl) {
          labelText = (wrappingLbl.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80);
        }
      }
      controls.push({
        controlTag: ctrl.tagName.toLowerCase(),
        inputType: inputType.slice(0, 32),
        labelText: labelText || null,
        placeholder: (ctrl.getAttribute('placeholder') || '').slice(0, 80) || null,
        required: ctrl.hasAttribute('required') || ctrl.getAttribute('aria-required') === 'true',
        nameAttr: (ctrl.getAttribute('name') || '').slice(0, 64) || null,
      });
    });

    const submitBtn = formEl.querySelector('button[type="submit"], button:not([type]), input[type="submit"]');
    const submitLabel = submitBtn
      ? submitBtn.tagName === 'INPUT'
        ? submitBtn.getAttribute('value')
        : (submitBtn.textContent || '').replace(/\s+/g, ' ').trim()
      : null;

    formControls.push({
      formSelectorHint: makeSelectorHint(formEl),
      methodAttribute: (formEl.getAttribute('method') || 'GET').toUpperCase().slice(0, 16),
      actionAttributePresent: Boolean(formEl.getAttribute('action')),
      submitButtonLabel: submitLabel ? submitLabel.slice(0, 80) : null,
      controls,
    });
  });

  // Extract visible Media References (<img>, <svg>, <video>)
  const mediaReferences: RawMediaObservation[] = [];
  document.querySelectorAll('img, svg, video').forEach((el) => {
    if (mediaReferences.length >= 30) return;
    const style = window.getComputedStyle(el);
    if (!isVisibleElement(el, style)) return;
    const rect = el.getBoundingClientRect();
    const w = Math.round(rect.width);
    const h = Math.round(rect.height);
    if (w === 0 && h === 0) return;
    const tagLower = el.tagName.toLowerCase();
    const selectorHint = makeSelectorHint(el);

    if (tagLower === 'img') {
      const imgEl = el as HTMLImageElement;
      const rawSrc = imgEl.currentSrc || imgEl.getAttribute('src') || '';
      const safeSrc = rawSrc.startsWith('data:')
        ? rawSrc.slice(0, 48).split(',')[0] + ',[inline-data-omitted]'
        : rawSrc.slice(0, 400);
      const altAttr = imgEl.getAttribute('alt');
      mediaReferences.push({
        mediaType: 'img',
        src: safeSrc || null,
        alt: altAttr !== null ? altAttr.slice(0, 160) : null,
        hasMissingAlt: altAttr === null,
        renderedWidthPx: w,
        renderedHeightPx: h,
        naturalWidthPx: Number.isFinite(imgEl.naturalWidth) ? imgEl.naturalWidth : null,
        naturalHeightPx: Number.isFinite(imgEl.naturalHeight) ? imgEl.naturalHeight : null,
        loaded: Boolean(imgEl.complete && imgEl.naturalWidth > 0),
        loadingAttr: imgEl.getAttribute('loading') || null,
        elementTag: 'img',
        selectorHint,
      });
    } else if (tagLower === 'svg') {
      const ariaLabel =
        el.getAttribute('aria-label') ||
        el.querySelector('title')?.textContent?.trim() ||
        null;
      mediaReferences.push({
        mediaType: 'svg',
        src: 'inline://svg',
        alt: ariaLabel ? ariaLabel.slice(0, 140) : null,
        hasMissingAlt: !ariaLabel && el.getAttribute('aria-hidden') !== 'true',
        renderedWidthPx: w,
        renderedHeightPx: h,
        naturalWidthPx: null,
        naturalHeightPx: null,
        loaded: true,
        loadingAttr: null,
        elementTag: 'svg',
        selectorHint,
      });
    } else if (tagLower === 'video') {
      const vid = el as HTMLVideoElement;
      const rawSrc = vid.currentSrc || vid.getAttribute('src') || vid.getAttribute('poster') || '';
      mediaReferences.push({
        mediaType: 'video',
        src: rawSrc ? rawSrc.slice(0, 400) : null,
        alt: el.getAttribute('aria-label')?.slice(0, 140) || null,
        hasMissingAlt: false,
        renderedWidthPx: w,
        renderedHeightPx: h,
        naturalWidthPx: vid.videoWidth || null,
        naturalHeightPx: vid.videoHeight || null,
        loaded: vid.readyState >= 2,
        loadingAttr: vid.getAttribute('preload') || null,
        elementTag: 'video',
        selectorHint,
      });
    }
  });

  // Catalog passive interaction candidates
  const passiveInteractions: RawPassiveInteractionCandidate[] = [];
  const interactionSeen = new Set<string>();
  document
    .querySelectorAll('details > summary, [role="tab"], [aria-expanded], a[href], button, form')
    .forEach((el) => {
      if (passiveInteractions.length >= 25) return;
      const style = window.getComputedStyle(el);
      if (!isVisibleElement(el, style)) return;
      const selectorHint = makeSelectorHint(el);
      const label = (
        el.textContent ||
        el.getAttribute('aria-label') ||
        el.getAttribute('name') ||
        el.tagName
      )
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 80);
      const key = `${selectorHint}:${label}`;
      if (interactionSeen.has(key)) return;
      interactionSeen.add(key);

      let kind: RawPassiveInteractionCandidate['interactionKind'] = 'uncertain';
      if (el.tagName === 'SUMMARY') kind = 'disclosure';
      else if (el.getAttribute('role') === 'tab') kind = 'tab';
      else if (el.hasAttribute('aria-expanded')) kind = 'accordion';
      else if (el.tagName === 'A' || el.tagName === 'FORM') kind = 'link_or_form';
      else if (el.tagName === 'BUTTON') kind = 'focusable';

      passiveInteractions.push({
        elementTag: el.tagName.toLowerCase(),
        selectorHint,
        triggerLabel: label || el.tagName.toLowerCase(),
        interactionKind: kind,
        observedOutcome: 'Detected in DOM; outcome depends on client script or navigation.',
      });
    });

  // Aggregate colors cleanly
  const sortedColors = Array.from(colorTracker.values())
    .sort((a, b) => b.hitCount - a.hitCount);
  const totalColorHits = sortedColors.reduce((sum, item) => sum + item.hitCount, 0) || 1;
  const colorDetails: RawColorObservation[] = sortedColors.slice(0, 16).map((info) => ({
    hex: info.hex,
    rgb: info.rgb,
    usage: info.usage,
    property: info.property,
    hitCount: info.hitCount,
    frequencyPercent: Math.max(1, Math.round((info.hitCount / totalColorHits) * 100)),
    elementTag: info.elementTag,
    selectorHint: info.selectorHint,
  }));

  const colors: ColorSwatch[] = colorDetails.slice(0, 8).map((c) => ({
    hex: c.hex,
    rgb: c.rgb,
    usage: c.usage,
    frequencyPercent: c.frequencyPercent,
  }));

  const links: string[] = [];
  const linkCandidates: ExtractedLinkCandidate[] = [];
  const seenHrefs = new Set<string>();
  let hashRouteCount = 0;

  document.querySelectorAll('a[href]').forEach((a) => {
    const rawAttr = (a.getAttribute('href') || '').trim();
    if (rawAttr.startsWith('#/') || rawAttr.startsWith('#!')) {
      hashRouteCount += 1;
    }
    if (linkCandidates.length >= 60) return;

    const resolvedHref = (a as HTMLAnchorElement).href || rawAttr;
    const candidateHref = resolvedHref || rawAttr;
    if (!candidateHref || seenHrefs.has(candidateHref)) return;
    seenHrefs.add(candidateHref);

    const inHeaderOrNav = Boolean(
      a.closest('header, nav, [role="navigation"], [role="banner"]')
    );
    const inFooter = Boolean(a.closest('footer, [role="contentinfo"]'));
    const text = (a.textContent || a.getAttribute('aria-label') || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80);
    const rel = (a.getAttribute('rel') || '').slice(0, 40);

    links.push(candidateHref);
    linkCandidates.push({
      href: candidateHref.slice(0, 2048),
      text: text || undefined,
      inHeaderOrNav,
      inFooter,
      rel: rel || undefined,
    });
  });

  const interactiveNavButtonCount = document.querySelectorAll(
    'header button:not([disabled]), nav button:not([disabled]), [role="navigation"] [role="button"], [role="navigation"] [role="menuitem"]'
  ).length;

  let frameworkHint: string | null = null;
  if (
    document.getElementById('__next') ||
    document.getElementById('__NEXT_DATA__') ||
    document.querySelector('script[src*="_next/"]')
  ) {
    frameworkHint = 'Next.js';
  } else if (document.getElementById('__nuxt')) {
    frameworkHint = 'Nuxt';
  } else if (document.querySelector('[ng-version]')) {
    frameworkHint = 'Angular';
  } else if (document.querySelector('[data-reactroot]')) {
    frameworkHint = 'React SPA';
  } else if (hashRouteCount > 0 || interactiveNavButtonCount > 0) {
    frameworkHint = 'Client-Side Router';
  }

  const dynamicSignals = {
    hasClientSideRouting: Boolean(
      frameworkHint || hashRouteCount > 0 || interactiveNavButtonCount > 0
    ),
    frameworkHint,
    interactiveNavButtonCount,
    hashRouteCount,
  };

  const hasPasswordInput = Boolean(document.querySelector('input[type="password"]'));
  const hasCaptchaWidget = Boolean(
    document.querySelector(
      '.g-recaptcha, .h-captcha, .cf-turnstile, iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="turnstile"], #challenge-form'
    )
  );
  const bodyTextSnippet = ((document.body?.innerText || '').replace(/\s+/g, ' ').trim()).slice(0, 600);

  return {
    pageTitle: (document.title || '').slice(0, 300),
    meta,
    viewportDefault: { width: viewportWidth, height: viewportHeight },
    scrollHeight: document.documentElement?.scrollHeight || 0,
    domNodeCount: nodeCount,
    domOutline,
    typography,
    colors,
    spacing,
    colorDetails,
    typographyDetails,
    spacingDetails,
    layoutWidths,
    gridAndFlexStructures,
    headerPatterns,
    footerPatterns,
    buttons,
    formControls,
    mediaReferences,
    reusablePatterns,
    pageSections,
    passiveInteractions,
    inaccessibleCrossOriginStylesheetsCount,
    detectedComponents: Array.from(componentSet),
    links,
    linkCandidates,
    dynamicSignals,
    hasPasswordInput,
    hasCaptchaWidget,
    bodyTextSnippet,
  };
}

/**
 * Lightweight browser-context layout snapshot executed after resizing Playwright
 * to each configured viewport (`desktop`, `tablet`, `mobile`).
 */
export function browserEvaluateResponsiveSnapshotScript(
  viewportName: string
): RawResponsiveViewportSnapshot {
  const viewportWidth = window.innerWidth || document.documentElement?.clientWidth || 1280;
  const viewportHeight = window.innerHeight || document.documentElement?.clientHeight || 800;
  const documentScrollWidth = document.documentElement?.scrollWidth || viewportWidth;
  const documentScrollHeight = document.documentElement?.scrollHeight || viewportHeight;

  const h1 = document.querySelector('h1');
  const h1FontSize = h1 ? window.getComputedStyle(h1).fontSize : null;

  const header = document.querySelector('header, nav, [role="banner"]');
  let headerHeightPx: number | null = null;
  let headerNavLinkVisibleCount = 0;
  let mobileToggleVisible = false;

  if (header) {
    const hStyle = window.getComputedStyle(header);
    if (hStyle.display !== 'none' && hStyle.visibility !== 'hidden') {
      headerHeightPx = Math.round(header.getBoundingClientRect().height);
      header.querySelectorAll('a[href]').forEach((a) => {
        const aStyle = window.getComputedStyle(a);
        const aRect = a.getBoundingClientRect();
        if (
          aStyle.display !== 'none' &&
          aStyle.visibility !== 'hidden' &&
          aRect.width > 0 &&
          aRect.height > 0
        ) {
          headerNavLinkVisibleCount += 1;
        }
      });
      header
        .querySelectorAll(
          'button[aria-expanded], button[aria-controls], button[aria-label*="menu" i], [data-nav-toggle]'
        )
        .forEach((btn) => {
          const bStyle = window.getComputedStyle(btn);
          const bRect = btn.getBoundingClientRect();
          if (
            bStyle.display !== 'none' &&
            bStyle.visibility !== 'hidden' &&
            bRect.width > 0 &&
            bRect.height > 0
          ) {
            mobileToggleVisible = true;
          }
        });
    }
  }

  const mainEl = document.querySelector('main') || document.body;
  const mainWidthPx = mainEl ? Math.round(mainEl.getBoundingClientRect().width) : null;

  const gridColumnSignatures: string[] = [];
  const gridSeen = new Set<string>();
  const walkerEl = document.body;
  if (walkerEl) {
    const elements = walkerEl.querySelectorAll('main *, section, div, ul');
    for (let i = 0; i < Math.min(elements.length, 150); i++) {
      const el = elements[i];
      const st = window.getComputedStyle(el);
      if (st.display === 'grid' || st.display === 'inline-grid') {
        const cols = (st.gridTemplateColumns || '').trim();
        if (cols && cols !== 'none' && !gridSeen.has(cols) && gridColumnSignatures.length < 8) {
          gridSeen.add(cols);
          const trackCount = cols.split(/\s+/).filter(Boolean).length;
          gridColumnSignatures.push(`${el.tagName.toLowerCase()}:${trackCount}col(${cols.slice(0, 60)})`);
        }
      }
    }
  }

  return {
    viewport: viewportName,
    viewportWidth,
    viewportHeight,
    documentScrollWidth,
    documentScrollHeight,
    hasHorizontalOverflow: documentScrollWidth > viewportWidth + 2,
    h1FontSize,
    headerHeightPx,
    headerNavLinkVisibleCount,
    mainWidthPx,
    gridColumnSignatures,
    mobileToggleVisible,
  };
}

function sanitizeMediaSrc(rawSrc: string | null): string | null {
  if (!rawSrc) return null;
  const trimmed = rawSrc.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('data:') || trimmed.startsWith('blob:') || trimmed.startsWith('inline://')) {
    return sanitizeUntrustedText(trimmed, 120);
  }
  const cleanUrl = sanitizePublicUrl(trimmed);
  return cleanUrl ? cleanUrl.slice(0, 500) : sanitizeUntrustedText(trimmed, 200);
}

export function sanitizeExtractedPageData(
  finalUrl: string,
  raw: RawBrowserExtraction
): SanitizedBrowserExtraction {
  const candidateSource: Array<{
    href: string;
    text?: string;
    inHeaderOrNav?: boolean;
    inFooter?: boolean;
    rel?: string;
  }> = raw.linkCandidates ?? raw.links.map((href) => ({ href }));

  const sanitizedCandidates: ExtractedLinkCandidate[] = candidateSource
    .slice(0, 60)
    .map((c) => ({
      href: String(c.href || '')
        .replace(/[\u0000-\u001F\u007F]/g, '')
        .trim()
        .slice(0, 2048),
      text: c.text ? sanitizeUntrustedText(c.text, 80) : undefined,
      inHeaderOrNav: Boolean(c.inHeaderOrNav),
      inFooter: Boolean(c.inFooter),
      rel: c.rel ? sanitizeUntrustedText(c.rel, 40) : undefined,
    }))
    .filter((c) => Boolean(c.href));

  return {
    finalUrl: sanitizePublicUrl(finalUrl),
    pageTitle: sanitizeUntrustedText(raw.pageTitle, 300) || sanitizePublicUrl(finalUrl),
    meta: sanitizeMetaTags(raw.meta),
    viewportDefault: raw.viewportDefault ?? { width: 1280, height: 800 },
    scrollHeight: raw.scrollHeight,
    domNodeCount: raw.domNodeCount,
    domOutline: raw.domOutline.map((node) => ({
      tag: sanitizeUntrustedText(node.tag, 20),
      role: node.role ? sanitizeUntrustedText(node.role, 30) : undefined,
      label: sanitizeUntrustedText(node.label, MAX_SAMPLE_TEXT_CHARS),
      childrenCount: node.childrenCount,
      depth: node.depth,
    })),
    typography: raw.typography.map((t) => ({
      role: sanitizeUntrustedText(t.role, 40),
      fontFamily: sanitizeUntrustedText(t.fontFamily, 120),
      fontSize: sanitizeUntrustedText(t.fontSize, 20),
      fontWeight: sanitizeUntrustedText(t.fontWeight, 20),
      lineHeight: sanitizeUntrustedText(t.lineHeight, 20),
      sampleText: t.sampleText ? sanitizeUntrustedText(t.sampleText, 80) : undefined,
    })),
    colors: raw.colors.map((c) => ({
      hex: sanitizeUntrustedText(c.hex, 20),
      rgb: c.rgb ? sanitizeUntrustedText(c.rgb, 40) : undefined,
      usage: sanitizeUntrustedText(c.usage, 60),
      frequencyPercent: c.frequencyPercent,
    })),
    spacing: raw.spacing.map((s) => ({
      token: sanitizeUntrustedText(s.token, 50),
      value: sanitizeUntrustedText(s.value, 30),
      context: sanitizeUntrustedText(s.context, 40),
    })),
    colorDetails: (raw.colorDetails ?? []).map((c) => ({
      hex: sanitizeUntrustedText(c.hex, 20),
      rgb: c.rgb ? sanitizeUntrustedText(c.rgb, 40) : undefined,
      usage: sanitizeUntrustedText(c.usage, 120),
      property: c.property,
      hitCount: Math.max(1, c.hitCount || 1),
      frequencyPercent: c.frequencyPercent ?? 1,
      elementTag: sanitizeUntrustedText(c.elementTag, 32) || 'unknown',
      selectorHint: sanitizeUntrustedText(c.selectorHint, 160) || 'unknown',
    })),
    typographyDetails: (raw.typographyDetails ?? []).map((t) => ({
      role: sanitizeUntrustedText(t.role, 40),
      fontFamily: sanitizeUntrustedText(t.fontFamily, 160),
      fontSize: sanitizeUntrustedText(t.fontSize, 30),
      fontWeight: sanitizeUntrustedText(t.fontWeight, 30),
      lineHeight: sanitizeUntrustedText(t.lineHeight, 30),
      letterSpacing: t.letterSpacing ? sanitizeUntrustedText(t.letterSpacing, 30) : undefined,
      sampleText: t.sampleText ? sanitizeUntrustedText(t.sampleText, 100) : undefined,
      elementTag: sanitizeUntrustedText(t.elementTag, 32) || 'unknown',
      selectorHint: sanitizeUntrustedText(t.selectorHint, 160) || 'unknown',
      fontLoaded: Boolean(t.fontLoaded),
    })),
    spacingDetails: (raw.spacingDetails ?? []).map((s) => ({
      token: sanitizeUntrustedText(s.token, 60),
      property: sanitizeUntrustedText(s.property, 40),
      value: sanitizeUntrustedText(s.value, 30),
      valuePx: s.valuePx ?? null,
      context: sanitizeUntrustedText(s.context, 60),
      elementTag: sanitizeUntrustedText(s.elementTag, 32) || 'unknown',
      selectorHint: sanitizeUntrustedText(s.selectorHint, 160) || 'unknown',
    })),
    layoutWidths: (raw.layoutWidths ?? []).map((lw) => ({
      elementTag: sanitizeUntrustedText(lw.elementTag, 32),
      selectorHint: sanitizeUntrustedText(lw.selectorHint, 160),
      renderedWidthPx: Math.max(0, lw.renderedWidthPx || 0),
      cssMaxWidth: sanitizeUntrustedText(lw.cssMaxWidth, 40) || 'none',
      isFullBleedEstimate: Boolean(lw.isFullBleedEstimate),
    })),
    gridAndFlexStructures: (raw.gridAndFlexStructures ?? []).map((gf) => ({
      display: gf.display,
      elementTag: sanitizeUntrustedText(gf.elementTag, 32),
      selectorHint: sanitizeUntrustedText(gf.selectorHint, 160),
      childCount: Math.max(0, gf.childCount || 0),
      gridTemplateColumns: gf.gridTemplateColumns
        ? sanitizeUntrustedText(gf.gridTemplateColumns, 160)
        : null,
      trackCountEstimate: gf.trackCountEstimate ?? null,
      flexDirection: gf.flexDirection ? sanitizeUntrustedText(gf.flexDirection, 30) : null,
      flexWrap: gf.flexWrap ? sanitizeUntrustedText(gf.flexWrap, 30) : null,
      justifyContent: gf.justifyContent ? sanitizeUntrustedText(gf.justifyContent, 40) : null,
      alignItems: gf.alignItems ? sanitizeUntrustedText(gf.alignItems, 40) : null,
      gap: gf.gap ? sanitizeUntrustedText(gf.gap, 40) : null,
      boundingBox: {
        width: Math.max(0, gf.boundingBox?.width ?? 0),
        height: Math.max(0, gf.boundingBox?.height ?? 0),
      },
    })),
    headerPatterns: (raw.headerPatterns ?? []).map((hp) => ({
      elementTag: sanitizeUntrustedText(hp.elementTag, 32),
      selectorHint: sanitizeUntrustedText(hp.selectorHint, 160),
      position: sanitizeUntrustedText(hp.position, 30) || 'static',
      widthPx: Math.max(0, hp.widthPx || 0),
      heightPx: Math.max(0, hp.heightPx || 0),
      navLinkCount: Math.max(0, hp.navLinkCount || 0),
      navLinks: (hp.navLinks ?? []).slice(0, 15).map((nl) => ({
        label: sanitizeUntrustedText(nl.label, 80),
        href: sanitizeMediaSrc(nl.href) || '',
      })),
      hasSearchControl: Boolean(hp.hasSearchControl),
      hasMobileToggleCue: Boolean(hp.hasMobileToggleCue),
    })),
    footerPatterns: (raw.footerPatterns ?? []).map((fp) => ({
      elementTag: sanitizeUntrustedText(fp.elementTag, 32),
      selectorHint: sanitizeUntrustedText(fp.selectorHint, 160),
      widthPx: Math.max(0, fp.widthPx || 0),
      heightPx: Math.max(0, fp.heightPx || 0),
      columnCountEstimate: Math.max(1, fp.columnCountEstimate || 1),
      linkCount: Math.max(0, fp.linkCount || 0),
      hasFormOrNewsletter: Boolean(fp.hasFormOrNewsletter),
      copyrightTextPreview: fp.copyrightTextPreview
        ? sanitizeUntrustedText(fp.copyrightTextPreview, 160)
        : null,
    })),
    buttons: (raw.buttons ?? []).map((b) => ({
      label: sanitizeUntrustedText(b.label, 80),
      elementTag: sanitizeUntrustedText(b.elementTag, 32),
      typeAttr: b.typeAttr ? sanitizeUntrustedText(b.typeAttr, 32) : null,
      selectorHint: sanitizeUntrustedText(b.selectorHint, 160),
      backgroundColor: b.backgroundColor ? sanitizeUntrustedText(b.backgroundColor, 24) : null,
      color: b.color ? sanitizeUntrustedText(b.color, 24) : null,
      borderColor: b.borderColor ? sanitizeUntrustedText(b.borderColor, 24) : null,
      borderRadius: b.borderRadius ? sanitizeUntrustedText(b.borderRadius, 30) : null,
      padding: b.padding ? sanitizeUntrustedText(b.padding, 40) : null,
      fontSize: b.fontSize ? sanitizeUntrustedText(b.fontSize, 24) : null,
      disabled: Boolean(b.disabled),
      variantEstimate: b.variantEstimate ?? 'uncertain',
    })),
    formControls: (raw.formControls ?? []).map((f) => ({
      formSelectorHint: sanitizeUntrustedText(f.formSelectorHint, 160),
      methodAttribute: f.methodAttribute ? sanitizeUntrustedText(f.methodAttribute, 16) : null,
      actionAttributePresent: Boolean(f.actionAttributePresent),
      submitButtonLabel: f.submitButtonLabel ? sanitizeUntrustedText(f.submitButtonLabel, 80) : null,
      controls: (f.controls ?? []).slice(0, 20).map((c) => ({
        controlTag: sanitizeUntrustedText(c.controlTag, 24),
        inputType: sanitizeUntrustedText(c.inputType, 32),
        labelText: c.labelText ? sanitizeUntrustedText(c.labelText, 100) : null,
        placeholder: c.placeholder ? sanitizeUntrustedText(c.placeholder, 100) : null,
        required: Boolean(c.required),
        nameAttr: c.nameAttr ? sanitizeUntrustedText(c.nameAttr, 64) : null,
      })),
    })),
    mediaReferences: (raw.mediaReferences ?? []).map((m) => ({
      mediaType: m.mediaType,
      src: sanitizeMediaSrc(m.src),
      alt: m.alt !== null && m.alt !== undefined ? sanitizeUntrustedText(m.alt, 160) : null,
      hasMissingAlt: Boolean(m.hasMissingAlt),
      renderedWidthPx: Math.max(0, m.renderedWidthPx || 0),
      renderedHeightPx: Math.max(0, m.renderedHeightPx || 0),
      naturalWidthPx: m.naturalWidthPx ?? null,
      naturalHeightPx: m.naturalHeightPx ?? null,
      loaded: m.loaded ?? null,
      loadingAttr: m.loadingAttr ? sanitizeUntrustedText(m.loadingAttr, 24) : null,
      elementTag: sanitizeUntrustedText(m.elementTag, 32) || m.mediaType,
      selectorHint: sanitizeUntrustedText(m.selectorHint, 160),
    })),
    reusablePatterns: (raw.reusablePatterns ?? []).map((rp) => ({
      componentName: sanitizeUntrustedText(rp.componentName, 80),
      patternKind: rp.patternKind,
      repeatCount: Math.max(1, rp.repeatCount || 1),
      classification: rp.classification,
      confidence: rp.confidence,
      description: sanitizeUntrustedText(rp.description, 240),
      componentSignature: sanitizeUntrustedText(rp.componentSignature, 160),
      elementTag: sanitizeUntrustedText(rp.elementTag, 32),
      selectorHint: sanitizeUntrustedText(rp.selectorHint, 160),
    })),
    pageSections: (raw.pageSections ?? []).map((ps) => ({
      sectionKey: sanitizeUntrustedText(ps.sectionKey, 120),
      elementTag: sanitizeUntrustedText(ps.elementTag, 32),
      selectorHint: sanitizeUntrustedText(ps.selectorHint, 160),
      headingText: ps.headingText ? sanitizeUntrustedText(ps.headingText, 120) : null,
      sectionRoleEstimate: sanitizeUntrustedText(ps.sectionRoleEstimate, 60),
      childCount: Math.max(0, ps.childCount || 0),
      boundingBox: {
        width: Math.max(0, ps.boundingBox?.width ?? 0),
        height: Math.max(0, ps.boundingBox?.height ?? 0),
      },
      componentSignature: sanitizeUntrustedText(ps.componentSignature, 160),
    })),
    passiveInteractions: (raw.passiveInteractions ?? []).map((pi) => ({
      elementTag: sanitizeUntrustedText(pi.elementTag, 32),
      selectorHint: sanitizeUntrustedText(pi.selectorHint, 160),
      triggerLabel: sanitizeUntrustedText(pi.triggerLabel, 100),
      interactionKind: pi.interactionKind,
      observedOutcome: sanitizeUntrustedText(pi.observedOutcome, 240),
    })),
    inaccessibleCrossOriginStylesheetsCount: raw.inaccessibleCrossOriginStylesheetsCount ?? 0,
    detectedComponents: raw.detectedComponents.map((c) => sanitizeUntrustedText(c, 50)),
    links: raw.links.map((l) => sanitizePublicUrl(l)).filter(Boolean),
    linkCandidates: sanitizedCandidates,
    dynamicSignals: raw.dynamicSignals ?? {
      hasClientSideRouting: false,
      frameworkHint: null,
      interactiveNavButtonCount: 0,
      hashRouteCount: 0,
    },
    hasPasswordInput: raw.hasPasswordInput,
    hasCaptchaWidget: raw.hasCaptchaWidget,
    bodyTextSnippet: sanitizeUntrustedText(raw.bodyTextSnippet, 600),
  };
}
