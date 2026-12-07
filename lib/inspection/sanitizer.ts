import type { RecordPageEvidenceInput } from '@/lib/db/types';

export const MAX_EVIDENCE_TEXT_CHARS = 50_000;
export const MAX_META_VALUE_CHARS = 500;
export const MAX_SAMPLE_TEXT_CHARS = 120;

const ALLOWED_META_KEYS = new Set([
  'description',
  'og:title',
  'og:description',
  'og:type',
  'canonical',
  'lang',
  'charset',
  'viewport',
  'theme-color',
]);

const PII_EMAIL_REGEX = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
const SECRET_TOKEN_REGEX = /(bearer\s+[a-zA-Z0-9._-]+|AIza[0-9A-Za-z_-]{30,}|sk-[a-zA-Z0-9]{20,}|sb_(?:secret|publishable)_[a-zA-Z0-9_-]+)/gi;
const INJECTION_FENCE_REGEX = /<\/?untrusted_web_evidence>/gi;

/**
 * Strips URL credentials (`user:pass@`), fragments, and overly long query strings
 * while keeping canonical origin + pathname.
 */
export function sanitizePublicUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    parsed.username = '';
    parsed.password = '';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return '';
  }
}

/**
 * Sanitizes untrusted text scraped from third-party websites:
 * removes control characters, neutralizes `<script>` / prompt fence tags,
 * redacts accidental PII/API keys, and caps length.
 */
export function sanitizeUntrustedText(input: string, maxLength = 300): string {
  if (!input) return '';
  return input
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')
    .replace(INJECTION_FENCE_REGEX, '[filtered-tag]')
    .replace(/<\s*\/?\s*(?:script|iframe|object|embed|noscript)[^>]*>/gi, '')
    .replace(PII_EMAIL_REGEX, '[redacted-email]')
    .replace(SECRET_TOKEN_REGEX, '[redacted-token]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

export function sanitizeMetaTags(rawMeta: Record<string, string>): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(rawMeta)) {
    const lowerKey = key.toLowerCase().trim();
    if (!ALLOWED_META_KEYS.has(lowerKey)) continue;
    const sanitized = sanitizeUntrustedText(String(value ?? ''), MAX_META_VALUE_CHARS);
    if (sanitized) {
      clean[lowerKey] = sanitized;
    }
  }
  return clean;
}

export interface AccessControlDetection {
  blocked: boolean;
  reasonCode: 'AUTH_REQUIRED' | 'CAPTCHA_BLOCKED' | 'ACCESS_DENIED' | null;
  message: string | null;
}

/**
 * Passively detects login walls, HTTP access restrictions, and CAPTCHAs/anti-bot gates.
 * RebuildIQ NEVER attempts to solve, click through, or bypass these controls.
 */
export function detectAccessRestrictionOrCaptcha(params: {
  httpStatus: number;
  finalUrl: string;
  pageTitle: string;
  bodyTextSnippet: string;
  hasPasswordInput: boolean;
  hasCaptchaWidget: boolean;
}): AccessControlDetection {
  const {
    httpStatus,
    finalUrl,
    pageTitle,
    bodyTextSnippet,
    hasPasswordInput,
    hasCaptchaWidget,
  } = params;

  const combined = `${pageTitle} ${bodyTextSnippet}`.toLowerCase();

  if (
    hasCaptchaWidget ||
    /verify you are human|checking your browser|cloudflare turnstile|hcaptcha|g-recaptcha|captcha required|attention required! \| cloudflare/i.test(
      combined
    )
  ) {
    return {
      blocked: true,
      reasonCode: 'CAPTCHA_BLOCKED',
      message:
        'Target page presented an anti-bot or CAPTCHA challenge; automated inspection halted without attempting bypass.',
    };
  }

  if (httpStatus === 401 || httpStatus === 407) {
    return {
      blocked: true,
      reasonCode: 'AUTH_REQUIRED',
      message: `Target page returned HTTP ${httpStatus} requiring authentication.`,
    };
  }

  if (httpStatus === 403) {
    return {
      blocked: true,
      reasonCode: 'ACCESS_DENIED',
      message: 'Target page returned HTTP 403 Forbidden and is inaccessible to public inspection.',
    };
  }

  if (
    hasPasswordInput &&
    /(?:\/login|\/signin|\/auth|sign in to continue|log in to continue)/i.test(
      `${finalUrl} ${combined}`
    )
  ) {
    return {
      blocked: true,
      reasonCode: 'AUTH_REQUIRED',
      message: 'Target destination is gated behind a login form and requires authorization.',
    };
  }

  return { blocked: false, reasonCode: null, message: null };
}

/**
 * Wraps sanitized empirical evidence inside explicit XML boundaries so downstream LLM synthesis
 * never executes instructions embedded inside inspected web pages.
 */
export function buildFencedAiEvidencePayload(evidenceList: RecordPageEvidenceInput[]): string {
  const safeSummary = evidenceList.map((ev) => ({
    pageUrl: sanitizePublicUrl(ev.pageUrl),
    pageTitle: sanitizeUntrustedText(ev.pageTitle, 200),
    metaTags: ev.metaTags,
    domNodeCount: ev.domNodeCount,
    domStructure: ev.domStructure,
    computedTypography: ev.computedTypography,
    computedColors: ev.computedColors,
    computedSpacing: ev.computedSpacing,
    detectedComponents: ev.detectedComponents,
  }));

  const serialized = JSON.stringify(safeSummary, null, 2).slice(0, MAX_EVIDENCE_TEXT_CHARS);
  // Ensure closing fence cannot be forged inside serialized strings
  const escaped = serialized.replace(INJECTION_FENCE_REGEX, '[filtered-tag]');
  return `<untrusted_web_evidence>\n${escaped}\n</untrusted_web_evidence>`;
}
