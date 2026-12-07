/**
 * Isolated RebuildIQ Browser Worker Subprocess (Zero-Secret Sandbox).
 *
 * Spawned with an explicitly sanitized environment (`buildIsolatedBrowserProcessEnv`):
 * - Receives NO database URIs, NO Supabase/API secrets, NO session keys.
 * - Routes ALL browser traffic through the supervisor's `SsrfEgressProxy`.
 * - Executes a single bounded page inspection inside an ephemeral BrowserContext,
 *   captures responsive layout measurements & PNGs per viewport, safely probes
 *   non-destructive in-page disclosures/tabs, and returns structured JSON over stdout.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { chromium } from 'playwright';

const MAX_REDIRECT_HOPS = 5;
const MAX_FULL_PAGE_HEIGHT_PX = 4096;

const VIEWPORT_MAP = {
  desktop: { width: 1280, height: 800, dbType: 'DESKTOP' },
  tablet: { width: 768, height: 1024, dbType: 'TABLET' },
  mobile: { width: 375, height: 812, dbType: 'MOBILE' },
};

function getRedirectChainLength(request) {
  let depth = 0;
  let current = request.redirectedFrom();
  while (current) {
    depth += 1;
    current = current.redirectedFrom();
  }
  return depth;
}

function browserExtractDom(limits) {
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

  const toHex = (rgb) => {
    const match = rgb.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/i);
    if (!match) return null;
    if (match[4] !== undefined && Number.parseFloat(match[4]) === 0) return null;
    const r = Number.parseInt(match[1], 10).toString(16).padStart(2, '0');
    const g = Number.parseInt(match[2], 10).toString(16).padStart(2, '0');
    const b = Number.parseInt(match[3], 10).toString(16).padStart(2, '0');
    return `#${r}${g}${b}`.toUpperCase();
  };

  const parsePx = (raw) => {
    if (!raw || typeof raw !== 'string') return null;
    const m = raw.trim().match(/^(-?\d+(?:\.\d+)?)px$/i);
    return m ? Math.round(Number.parseFloat(m[1]) * 100) / 100 : null;
  };

  const makeSelectorHint = (el) => {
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

  const isVisibleElement = (el, style) => {
    if (el.getAttribute('aria-hidden') === 'true') return false;
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    if (style.opacity === '0') return false;
    return true;
  };

  const countCssTracks = (template) => {
    if (!template || template === 'none') return null;
    const parts = template.trim().split(/\s+/).filter(Boolean);
    return parts.length > 0 ? parts.length : null;
  };

  const meta = {};
  if (document.documentElement && document.documentElement.lang) {
    meta.lang = document.documentElement.lang;
  }
  if (document.characterSet) {
    meta.charset = document.characterSet;
  }
  const canonical = document.querySelector('link[rel="canonical"]')?.getAttribute('href');
  if (canonical) meta.canonical = canonical;

  document.querySelectorAll('meta').forEach((el) => {
    const key = el.getAttribute('name') || el.getAttribute('property') || '';
    const content = el.getAttribute('content') || '';
    if (key && content) meta[key.toLowerCase()] = content.slice(0, 500);
  });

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

  const domOutline = [];
  const colorTracker = new Map();
  const spacing = [];
  const spacingDetails = [];
  const spacingSeen = new Set();
  const layoutWidths = [];
  const layoutWidthSeen = new Set();
  const gridAndFlexStructures = [];
  const componentSet = new Set();
  const reusablePatterns = [];
  const reusablePatternSeen = new Set();
  const pageSections = [];
  const sectionSeen = new Set();

  let nodeCount = 0;
  let totalTextChars = 0;
  const body = document.body;
  const viewportWidth = window.innerWidth || 1280;
  const viewportHeight = window.innerHeight || 800;

  if (body) {
    const stack = [{ el: body, depth: 0 }];
    while (stack.length > 0 && nodeCount < MAX_NODES) {
      const current = stack.pop();
      const el = current.el;
      if (IGNORED_TAGS.has(el.tagName)) continue;

      const style = window.getComputedStyle(el);
      if (!isVisibleElement(el, style)) continue;

      nodeCount += 1;
      const tagLower = el.tagName.toLowerCase();
      const selectorHint = makeSelectorHint(el);
      const rect = el.getBoundingClientRect();

      const recordColor = (rawCssColor, property, usageLabel) => {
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
        for (const p of [
          { prop: 'padding-top', tokenPrefix: 'pad-y', val: style.paddingTop },
          { prop: 'padding-left', tokenPrefix: 'pad-x', val: style.paddingLeft },
          { prop: 'margin-bottom', tokenPrefix: 'margin-y', val: style.marginBottom },
          { prop: 'gap', tokenPrefix: 'layout-gap', val: style.gap },
        ]) {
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

      if (
        (style.display === 'grid' ||
          style.display === 'inline-grid' ||
          style.display === 'flex' ||
          style.display === 'inline-flex') &&
        el.children.length >= 1 &&
        gridAndFlexStructures.length < 25
      ) {
        const displayType = style.display;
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

        if (el.children.length >= 2) {
          const childSignatures = Array.from(el.children).map((child) => {
            const childTags = Array.from(child.children)
              .slice(0, 4)
              .map((gc) => gc.tagName.toLowerCase())
              .join('+');
            return `${child.tagName.toLowerCase()}[${childTags}]`;
          });
          const sigCounts = new Map();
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

  if (componentSet.has('HeaderNav')) {
    const h = document.querySelector('header, nav');
    reusablePatterns.push({
      componentName: 'HeaderNav',
      patternKind: 'header_nav',
      repeatCount: document.querySelectorAll('header, nav').length || 1,
      classification: 'EXACT_DOM',
      confidence: 'HIGH',
      description: 'Semantic <header>/<nav> navigation landmark observed in DOM',
      componentSignature: 'landmark:header_nav',
      elementTag: h?.tagName.toLowerCase() || 'header',
      selectorHint: h ? makeSelectorHint(h) : 'header',
    });
  }
  if (componentSet.has('Footer')) {
    const f = document.querySelector('footer');
    reusablePatterns.push({
      componentName: 'Footer',
      patternKind: 'footer',
      repeatCount: document.querySelectorAll('footer').length || 1,
      classification: 'EXACT_DOM',
      confidence: 'HIGH',
      description: 'Semantic <footer> landmark observed in DOM',
      componentSignature: 'landmark:footer',
      elementTag: 'footer',
      selectorHint: f ? makeSelectorHint(f) : 'footer',
    });
  }
  const tl = document.querySelector('[role="tablist"]');
  if (tl) {
    componentSet.add('TabGroup');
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
  const acc = document.querySelector('details, [aria-expanded]');
  if (acc) {
    componentSet.add('AccordionDisclosure');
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
  const dlg = document.querySelector('dialog, [role="dialog"]');
  if (dlg) {
    componentSet.add('DialogModal');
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

  const typography = [];
  const typographyDetails = [];
  for (const item of [
    { role: 'Heading 1', selector: 'h1' },
    { role: 'Heading 2', selector: 'h2' },
    { role: 'Heading 3', selector: 'h3' },
    { role: 'Heading 4', selector: 'h4' },
    { role: 'Body', selector: 'p, main, body' },
    { role: 'Nav Link', selector: 'header a, nav a' },
    { role: 'Action / Button', selector: 'button, a[role="button"]' },
    { role: 'Form Label / Input', selector: 'label, input:not([type="hidden"])' },
  ]) {
    let el = null;
    let style = null;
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

  const headerPatterns = [];
  document.querySelectorAll('header, [role="banner"], nav').forEach((el) => {
    if (headerPatterns.length >= 4) return;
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
      href: (a.href || a.getAttribute('href') || '').slice(0, 400),
    }));
    headerPatterns.push({
      elementTag: el.tagName.toLowerCase(),
      selectorHint: makeSelectorHint(el),
      position: style.position || 'static',
      widthPx: Math.round(rect.width),
      heightPx: Math.round(rect.height),
      navLinkCount: navAnchors.length,
      navLinks,
      hasSearchControl: Boolean(
        el.querySelector('input[type="search"], [role="search"], input[placeholder*="search" i]')
      ),
      hasMobileToggleCue: Boolean(
        el.querySelector(
          'button[aria-expanded], button[aria-controls], button[aria-label*="menu" i], [data-nav-toggle]'
        )
      ),
    });
  });

  const footerPatterns = [];
  document.querySelectorAll('footer, [role="contentinfo"]').forEach((el) => {
    if (footerPatterns.length >= 3) return;
    const style = window.getComputedStyle(el);
    if (!isVisibleElement(el, style)) return;
    const rect = el.getBoundingClientRect();
    let columnCountEstimate = 1;
    let gridOrFlexChild = null;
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

  const buttons = [];
  const seenButtons = new Set();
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
      const variantEstimate = bgHex ? 'primary' : borderHex ? 'secondary' : style.backgroundColor ? 'ghost' : 'uncertain';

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
        disabled: Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true'),
        variantEstimate,
      });
    });

  const formControls = [];
  document.querySelectorAll('form').forEach((formEl) => {
    if (formControls.length >= 15) return;
    const style = window.getComputedStyle(formEl);
    if (!isVisibleElement(formEl, style)) return;
    const controls = [];
    formEl.querySelectorAll('input, select, textarea').forEach((ctrl) => {
      if (controls.length >= 20) return;
      const inputType = (ctrl.getAttribute('type') || ctrl.tagName.toLowerCase()).toLowerCase();
      if (inputType === 'hidden' || inputType === 'password') return;
      const id = ctrl.getAttribute('id');
      let labelText = ctrl.getAttribute('aria-label') || null;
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

  const mediaReferences = [];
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
      const rawSrc = el.currentSrc || el.getAttribute('src') || '';
      const safeSrc = rawSrc.startsWith('data:')
        ? rawSrc.slice(0, 48).split(',')[0] + ',[inline-data-omitted]'
        : rawSrc.slice(0, 400);
      const altAttr = el.getAttribute('alt');
      mediaReferences.push({
        mediaType: 'img',
        src: safeSrc || null,
        alt: altAttr !== null ? altAttr.slice(0, 160) : null,
        hasMissingAlt: altAttr === null,
        renderedWidthPx: w,
        renderedHeightPx: h,
        naturalWidthPx: Number.isFinite(el.naturalWidth) ? el.naturalWidth : null,
        naturalHeightPx: Number.isFinite(el.naturalHeight) ? el.naturalHeight : null,
        loaded: Boolean(el.complete && el.naturalWidth > 0),
        loadingAttr: el.getAttribute('loading') || null,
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
      const rawSrc = el.currentSrc || el.getAttribute('src') || el.getAttribute('poster') || '';
      mediaReferences.push({
        mediaType: 'video',
        src: rawSrc ? rawSrc.slice(0, 400) : null,
        alt: el.getAttribute('aria-label')?.slice(0, 140) || null,
        hasMissingAlt: false,
        renderedWidthPx: w,
        renderedHeightPx: h,
        naturalWidthPx: el.videoWidth || null,
        naturalHeightPx: el.videoHeight || null,
        loaded: el.readyState >= 2,
        loadingAttr: el.getAttribute('preload') || null,
        elementTag: 'video',
        selectorHint,
      });
    }
  });

  const passiveInteractions = [];
  const interactionSeen = new Set();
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

      let kind = 'uncertain';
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

  const sortedColors = Array.from(colorTracker.values()).sort((a, b) => b.hitCount - a.hitCount);
  const totalColorHits = sortedColors.reduce((sum, item) => sum + item.hitCount, 0) || 1;
  const colorDetails = sortedColors.slice(0, 16).map((info) => ({
    hex: info.hex,
    rgb: info.rgb,
    usage: info.usage,
    property: info.property,
    hitCount: info.hitCount,
    frequencyPercent: Math.max(1, Math.round((info.hitCount / totalColorHits) * 100)),
    elementTag: info.elementTag,
    selectorHint: info.selectorHint,
  }));

  const colors = colorDetails.slice(0, 8).map((c) => ({
    hex: c.hex,
    rgb: c.rgb,
    usage: c.usage,
    frequencyPercent: c.frequencyPercent,
  }));

  const links = [];
  const linkCandidates = [];
  const seenHrefs = new Set();
  let hashRouteCount = 0;

  document.querySelectorAll('a[href]').forEach((a) => {
    const rawAttr = (a.getAttribute('href') || '').trim();
    if (rawAttr.startsWith('#/') || rawAttr.startsWith('#!')) {
      hashRouteCount += 1;
    }
    if (linkCandidates.length >= 60) return;

    const candidateHref = a.href || rawAttr;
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

  let frameworkHint = null;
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
  const bodyTextSnippet = (document.body?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 600);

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

function browserExtractResponsiveSnapshot(viewportName) {
  const viewportWidth = window.innerWidth || document.documentElement?.clientWidth || 1280;
  const viewportHeight = window.innerHeight || document.documentElement?.clientHeight || 800;
  const documentScrollWidth = document.documentElement?.scrollWidth || viewportWidth;
  const documentScrollHeight = document.documentElement?.scrollHeight || viewportHeight;

  const h1 = document.querySelector('h1');
  const h1FontSize = h1 ? window.getComputedStyle(h1).fontSize : null;

  const header = document.querySelector('header, nav, [role="banner"]');
  let headerHeightPx = null;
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

  const gridColumnSignatures = [];
  const gridSeen = new Set();
  if (document.body) {
    const elements = document.body.querySelectorAll('main *, section, div, ul');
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

/**
 * Probes strictly read-only UI disclosure/tab controls after screenshots & initial DOM
 * extraction complete. Never follows anchors, submits forms, or touches auth/destructive controls.
 */
async function probeSafeVisibleInteractions(page) {
  const UNSAFE_LABEL_REGEX = /login|log-in|signin|sign-in|signout|sign-out|logout|register|signup|buy|purchase|checkout|pay|delete|remove|cancel|unsubscribe|submit/i;
  const results = [];
  const beforeUrl = page.url();

  try {
    const candidates = await page.evaluate(() => {
      const items = [];
      const pick = (selector, kind) => {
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
      if (UNSAFE_LABEL_REGEX.test(c.label)) continue;
      if (page.url() !== beforeUrl) break;

      const locator = page.locator(`[data-riq-probe-id="${c.probeId}"]`).first();
      const visible = await locator.isVisible().catch(() => false);
      if (!visible) continue;

      const beforeState = await locator.evaluate((el, controlsId) => {
        const details = el.closest('details');
        const target = controlsId ? document.getElementById(controlsId) : null;
        return {
          ariaExpanded: el.getAttribute('aria-expanded'),
          ariaSelected: el.getAttribute('aria-selected'),
          detailsOpen: details ? details.hasAttribute('open') : null,
          targetHidden: target ? (window.getComputedStyle(target).display === 'none' || target.hasAttribute('hidden')) : null,
        };
      }, c.controlsId);

      await locator.click({ timeout: 500 }).catch(() => {});

      const afterState = await locator.evaluate((el, controlsId) => {
        const details = el.closest('details');
        const target = controlsId ? document.getElementById(controlsId) : null;
        return {
          ariaExpanded: el.getAttribute('aria-expanded'),
          ariaSelected: el.getAttribute('aria-selected'),
          detailsOpen: details ? details.hasAttribute('open') : null,
          targetHidden: target ? (window.getComputedStyle(target).display === 'none' || target.hasAttribute('hidden')) : null,
        };
      }, c.controlsId);

      const changedParts = [];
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
        changedParts.push(`controlledPanelHidden: ${beforeState.targetHidden} -> ${afterState.targetHidden}`);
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
    // Non-fatal probe guard
  }

  return results;
}

async function readStdinJson() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function main() {
  const spec = await readStdinJson();
  let browser = null;
  let context = null;

  try {
    browser = await chromium.launch({
      headless: true,
      executablePath: spec.executablePath || undefined,
      args: spec.chromiumArgs,
      proxy: { server: spec.proxyUrl, bypass: '' },
      timeout: Math.min(20_000, spec.pageTimeoutMs),
    });

    let browserCrashed = false;
    browser.on('disconnected', () => {
      browserCrashed = true;
    });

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

    await context.route('**/*', async (route, request) => {
      const urlStr = request.url();
      if (!urlStr.startsWith('http://') && !urlStr.startsWith('https://')) {
        await route.abort('blockedbyclient').catch(() => {});
        return;
      }
      if (getRedirectChainLength(request) > MAX_REDIRECT_HOPS) {
        await route.abort('blockedbyclient').catch(() => {});
        return;
      }
      const headers = {};
      for (const [k, v] of Object.entries(request.headers())) {
        const lower = k.toLowerCase();
        if (lower === 'cookie' || lower === 'authorization' || lower === 'x-forwarded-for') continue;
        headers[k] = v;
      }
      await route.continue({ headers }).catch(() => {});
    });

    const page = await context.newPage();
    page.on('dialog', (d) => void d.dismiss().catch(() => {}));
    context.on('page', (popup) => void popup.close().catch(() => {}));

    let pageCrashed = false;
    page.on('crash', () => {
      pageCrashed = true;
    });

    let response;
    try {
      response = await page.goto(spec.targetUrl, {
        waitUntil: 'domcontentloaded',
        timeout: spec.pageTimeoutMs,
      });
    } catch (navErr) {
      const msg = navErr?.message || 'Navigation error';
      const code =
        navErr?.name === 'TimeoutError' || /timeout/i.test(msg)
          ? 'PAGE_NAVIGATION_TIMEOUT'
          : pageCrashed || browserCrashed
          ? 'BROWSER_CRASH'
          : /ERR_NAME_NOT_RESOLVED/i.test(msg)
          ? 'DNS_NXDOMAIN'
          : 'NAVIGATION_ERROR';
      process.stdout.write(JSON.stringify({ ok: false, errorCode: code, errorMessage: msg }));
      return;
    }

    const httpStatus = response ? response.status() : 200;
    const ssrfHeader = response ? response.headers()['x-rebuildiq-ssrf-blocked'] : undefined;
    if (ssrfHeader) {
      process.stdout.write(
        JSON.stringify({
          ok: false,
          errorCode: ssrfHeader,
          errorMessage: `Blocked by network egress proxy (${ssrfHeader})`,
        })
      );
      return;
    }

    const finalUrl = page.url() || spec.targetUrl;

    if (httpStatus === 404 || httpStatus === 410 || httpStatus === 429 || httpStatus >= 500) {
      process.stdout.write(
        JSON.stringify({
          ok: true,
          httpStatus,
          finalUrl,
          rawExtraction: {
            pageTitle: '',
            meta: {},
            scrollHeight: 0,
            domNodeCount: 0,
            domOutline: [],
            typography: [],
            colors: [],
            spacing: [],
            detectedComponents: [],
            links: [],
            hasPasswordInput: false,
            hasCaptchaWidget: false,
            bodyTextSnippet: '',
          },
          responsiveLayouts: [],
          probedInteractions: [],
          screenshots: [],
          sandboxEnvKeys: Object.keys(process.env),
        })
      );
      return;
    }

    if (httpStatus !== 401 && httpStatus !== 403 && httpStatus !== 407) {
      await page
        .waitForLoadState('networkidle', { timeout: Math.min(1500, spec.pageTimeoutMs) })
        .catch(() => {});
    }

    const rawExtraction = await Promise.race([
      page.evaluate(browserExtractDom, {
        maxDepth: 15,
        maxNodes: 3000,
        maxTextChars: 50_000,
      }),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('DOM evaluation timed out')), spec.evalTimeoutMs || 10_000)
      ),
    ]);

    const skipScreenshots = httpStatus === 401 || httpStatus === 403 || httpStatus === 407;

    const urlSlug = crypto.createHash('sha1').update(finalUrl).digest('hex').slice(0, 10);
    const screenshots = [];
    const responsiveLayouts = [];

    if (!skipScreenshots) {
      for (const vp of spec.viewports) {
        const vpSpec = VIEWPORT_MAP[vp];
        if (!vpSpec) continue;
        await page.setViewportSize({ width: vpSpec.width, height: vpSpec.height });

        const vpSnapshot = await page
          .evaluate(browserExtractResponsiveSnapshot, vp)
          .catch(() => null);
        if (vpSnapshot) {
          responsiveLayouts.push(vpSnapshot);
        }

        const pngBuffer = await page.screenshot({
          type: 'png',
          fullPage: false,
          timeout: Math.min(15_000, spec.pageTimeoutMs),
        });
        const fileName = `${urlSlug}-${vp}.png`;
        await fs.writeFile(path.join(spec.outputDir, fileName), pngBuffer);
        screenshots.push({
          viewport: vp,
          viewportType: vpSpec.dbType,
          width: vpSpec.width,
          height: vpSpec.height,
          fileName,
        });

        if (
          spec.captureFullPage &&
          vp === 'desktop' &&
          rawExtraction.scrollHeight > vpSpec.height &&
          rawExtraction.scrollHeight <= MAX_FULL_PAGE_HEIGHT_PX
        ) {
          const fullPng = await page.screenshot({
            type: 'png',
            fullPage: true,
            timeout: Math.min(15_000, spec.pageTimeoutMs),
          });
          await fs.writeFile(path.join(spec.outputDir, `${urlSlug}-desktop-full.png`), fullPng);
        }
      }
    }

    const probedInteractions = !skipScreenshots
      ? await probeSafeVisibleInteractions(page)
      : [];

    process.stdout.write(
      JSON.stringify({
        ok: true,
        httpStatus,
        finalUrl,
        rawExtraction,
        responsiveLayouts,
        probedInteractions,
        screenshots,
        sandboxEnvKeys: Object.keys(process.env),
      })
    );
  } catch (err) {
    process.stdout.write(
      JSON.stringify({
        ok: false,
        errorCode: 'SANDBOX_ERROR',
        errorMessage: err instanceof Error ? err.message : String(err),
      })
    );
  } finally {
    if (context) await context.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
  }
}

void main();
