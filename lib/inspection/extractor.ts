import type {
  ColorSwatch,
  DomNodeSummary,
  SpacingMetric,
  TypographyToken,
} from '@/lib/analysis/types';
import {
  MAX_SAMPLE_TEXT_CHARS,
  sanitizeMetaTags,
  sanitizePublicUrl,
  sanitizeUntrustedText,
} from './sanitizer';

export interface RawBrowserExtraction {
  pageTitle: string;
  meta: Record<string, string>;
  scrollHeight: number;
  domNodeCount: number;
  domOutline: DomNodeSummary[];
  typography: TypographyToken[];
  colors: ColorSwatch[];
  spacing: SpacingMetric[];
  detectedComponents: string[];
  links: string[];
  hasPasswordInput: boolean;
  hasCaptchaWidget: boolean;
  bodyTextSnippet: string;
}

export interface SanitizedBrowserExtraction extends RawBrowserExtraction {
  finalUrl: string;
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
    'SVG',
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

  const domOutline: Array<{
    tag: string;
    role?: string;
    label: string;
    childrenCount: number;
    depth: number;
  }> = [];
  const colorCounts = new Map<string, { usage: string; count: number }>();
  const spacing: Array<{ token: string; value: string; context: string }> = [];
  const spacingSeen = new Set<string>();
  const componentSet = new Set<string>();

  let nodeCount = 0;
  let totalTextChars = 0;
  const body = document.body;

  if (body) {
    const stack: Array<{ el: Element; depth: number }> = [{ el: body, depth: 0 }];

    while (stack.length > 0 && nodeCount < MAX_NODES) {
      const current = stack.pop()!;
      const el = current.el;
      if (IGNORED_TAGS.has(el.tagName)) continue;
      if (el.getAttribute('aria-hidden') === 'true') continue;

      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') continue;

      nodeCount += 1;

      const bgHex = toHex(style.backgroundColor);
      if (bgHex) {
        const entry = colorCounts.get(bgHex) || { usage: `Background (${el.tagName.toLowerCase()})`, count: 0 };
        entry.count += 1;
        colorCounts.set(bgHex, entry);
      }

      const fgHex = toHex(style.color);
      if (fgHex) {
        const entry = colorCounts.get(fgHex) || { usage: `Text (${el.tagName.toLowerCase()})`, count: 0 };
        entry.count += 1;
        colorCounts.set(fgHex, entry);
      }

      if (LANDMARK_TAGS.has(el.tagName) && domOutline.length < 40) {
        const textPreview =
          totalTextChars < limits.maxTextChars
            ? (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80)
            : '';
        totalTextChars += textPreview.length;
        const ariaLabel = el.getAttribute('aria-label') || '';
        domOutline.push({
          tag: el.tagName.toLowerCase(),
          role: el.getAttribute('role') || undefined,
          label: ariaLabel || textPreview || el.tagName.toLowerCase(),
          childrenCount: el.children.length,
          depth: current.depth,
        });
      }

      if (el.tagName === 'HEADER' || el.tagName === 'NAV') componentSet.add('HeaderNav');
      if (el.tagName === 'FOOTER') componentSet.add('Footer');
      if (el.tagName === 'TABLE') componentSet.add('DataTable');
      if (el.tagName === 'FORM') componentSet.add('FormSection');
      if (style.display === 'grid' && el.children.length >= 2) componentSet.add('GridSection');

      if (
        (el.tagName === 'MAIN' || el.tagName === 'SECTION' || el.tagName === 'HEADER') &&
        spacing.length < 10
      ) {
        if (style.paddingTop && style.paddingTop !== '0px') {
          const key = `padding-top:${style.paddingTop}`;
          if (!spacingSeen.has(key)) {
            spacingSeen.add(key);
            spacing.push({
              token: `section-padding-${spacing.length + 1}`,
              value: style.paddingTop,
              context: el.tagName.toLowerCase(),
            });
          }
        }
        if (style.maxWidth && style.maxWidth !== 'none') {
          const key = `max-width:${style.maxWidth}`;
          if (!spacingSeen.has(key)) {
            spacingSeen.add(key);
            spacing.push({
              token: 'container-max-width',
              value: style.maxWidth,
              context: el.tagName.toLowerCase(),
            });
          }
        }
      }

      if (current.depth < MAX_DEPTH) {
        for (let i = el.children.length - 1; i >= 0; i--) {
          stack.push({ el: el.children[i], depth: current.depth + 1 });
        }
      }
    }
  }

  // Extract representative typography roles
  const typography: Array<{
    role: string;
    fontFamily: string;
    fontSize: string;
    fontWeight: string;
    lineHeight: string;
    sampleText?: string;
  }> = [];

  const typoSelectors: Array<{ role: string; selector: string }> = [
    { role: 'Heading 1', selector: 'h1' },
    { role: 'Heading 2', selector: 'h2' },
    { role: 'Body', selector: 'p, main, body' },
    { role: 'Action / Button', selector: 'button, a[role="button"]' },
  ];

  for (const item of typoSelectors) {
    const el = document.querySelector(item.selector);
    if (!el) continue;
    const style = window.getComputedStyle(el);
    typography.push({
      role: item.role,
      fontFamily: style.fontFamily,
      fontSize: style.fontSize,
      fontWeight: style.fontWeight,
      lineHeight: style.lineHeight,
      sampleText: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80) || undefined,
    });
  }

  const totalColorHits = Array.from(colorCounts.values()).reduce((sum, v) => sum + v.count, 0) || 1;
  const colors = Array.from(colorCounts.entries())
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, 8)
    .map(([hex, info]) => ({
      hex,
      usage: info.usage,
      frequencyPercent: Math.max(1, Math.round((info.count / totalColorHits) * 100)),
    }));

  const links: string[] = [];
  const seenLinks = new Set<string>();
  document.querySelectorAll('a[href]').forEach((a) => {
    if (links.length >= 25) return;
    const href = (a as HTMLAnchorElement).href;
    if (href && !seenLinks.has(href)) {
      seenLinks.add(href);
      links.push(href);
    }
  });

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
    scrollHeight: document.documentElement?.scrollHeight || 0,
    domNodeCount: nodeCount,
    domOutline,
    typography,
    colors,
    spacing,
    detectedComponents: Array.from(componentSet),
    links,
    hasPasswordInput,
    hasCaptchaWidget,
    bodyTextSnippet,
  };
}

export function sanitizeExtractedPageData(
  finalUrl: string,
  raw: RawBrowserExtraction
): SanitizedBrowserExtraction {
  return {
    finalUrl: sanitizePublicUrl(finalUrl),
    pageTitle: sanitizeUntrustedText(raw.pageTitle, 300) || sanitizePublicUrl(finalUrl),
    meta: sanitizeMetaTags(raw.meta),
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
      usage: sanitizeUntrustedText(c.usage, 60),
      frequencyPercent: c.frequencyPercent,
    })),
    spacing: raw.spacing.map((s) => ({
      token: sanitizeUntrustedText(s.token, 50),
      value: sanitizeUntrustedText(s.value, 30),
      context: sanitizeUntrustedText(s.context, 40),
    })),
    detectedComponents: raw.detectedComponents.map((c) => sanitizeUntrustedText(c, 50)),
    links: raw.links.map((l) => sanitizePublicUrl(l)).filter(Boolean),
    hasPasswordInput: raw.hasPasswordInput,
    hasCaptchaWidget: raw.hasCaptchaWidget,
    bodyTextSnippet: sanitizeUntrustedText(raw.bodyTextSnippet, 600),
  };
}
