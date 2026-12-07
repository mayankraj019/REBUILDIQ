/**
 * Isolated RebuildIQ Browser Worker Subprocess (Zero-Secret Sandbox).
 *
 * Spawned with an explicitly sanitized environment (`buildIsolatedBrowserProcessEnv`):
 * - Receives NO database URIs, NO Supabase/API secrets, NO session keys.
 * - Routes ALL browser traffic through the supervisor's `SsrfEgressProxy`.
 * - Executes a single bounded page inspection inside an ephemeral BrowserContext,
 *   writes captured PNGs + DOM JSON into an isolated scratch folder, and returns
 *   structured JSON over stdout.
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

  const toHex = (rgb) => {
    const match = rgb.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/i);
    if (!match) return null;
    if (match[4] !== undefined && Number.parseFloat(match[4]) === 0) return null;
    const r = Number.parseInt(match[1], 10).toString(16).padStart(2, '0');
    const g = Number.parseInt(match[2], 10).toString(16).padStart(2, '0');
    const b = Number.parseInt(match[3], 10).toString(16).padStart(2, '0');
    return `#${r}${g}${b}`.toUpperCase();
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

  const domOutline = [];
  const colorCounts = new Map();
  const spacing = [];
  const spacingSeen = new Set();
  const componentSet = new Set();

  let nodeCount = 0;
  let totalTextChars = 0;
  const body = document.body;

  if (body) {
    const stack = [{ el: body, depth: 0 }];
    while (stack.length > 0 && nodeCount < MAX_NODES) {
      const current = stack.pop();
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

  const typography = [];
  for (const item of [
    { role: 'Heading 1', selector: 'h1' },
    { role: 'Heading 2', selector: 'h2' },
    { role: 'Body', selector: 'p, main, body' },
    { role: 'Action / Button', selector: 'button, a[role="button"]' },
  ]) {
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
    scrollHeight: document.documentElement?.scrollHeight || 0,
    domNodeCount: nodeCount,
    domOutline,
    typography,
    colors,
    spacing,
    detectedComponents: Array.from(componentSet),
    links,
    linkCandidates,
    dynamicSignals,
    hasPasswordInput,
    hasCaptchaWidget,
    bodyTextSnippet,
  };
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

    // Do not capture screenshots of auth-gated/forbidden pages
    const skipScreenshots = httpStatus === 401 || httpStatus === 403 || httpStatus === 407;

    const urlSlug = crypto.createHash('sha1').update(finalUrl).digest('hex').slice(0, 10);
    const screenshots = [];

    if (!skipScreenshots) {
      for (const vp of spec.viewports) {
      const vpSpec = VIEWPORT_MAP[vp];
      if (!vpSpec) continue;
      await page.setViewportSize({ width: vpSpec.width, height: vpSpec.height });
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

    // Also include observed sandbox env keys (without values!) for verification
    process.stdout.write(
      JSON.stringify({
        ok: true,
        httpStatus,
        finalUrl,
        rawExtraction,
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
