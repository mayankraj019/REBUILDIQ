# RebuildIQ Controlled Page-Discovery Pipeline

RebuildIQ extends its isolated Playwright inspection worker with a controlled, non-exhaustive multi-page discovery pipeline implemented across:

- `lib/db/state-machine.ts` (`normalizePageUrl`, `normalizeDomainFromUrl`)
- `lib/inspection/discovery.ts` (`classifyAndFilterCandidateLinks`)
- `lib/inspection/layout-analyzer.ts` (`inferPageLayoutType`, `analyzeSiteLayoutAndComponents`, `buildDiscoveryCoverageReport`)
- `lib/inspection/extractor.ts` & `worker/browser-worker-child.mjs` (context-aware link candidate & SPA signal extraction)
- `lib/jobs/processor.ts` (`AnalysisJobProcessor` crawl loop, limits, security revalidation, and route persistence)
- `lib/inspection/playwright-backend.ts` (cross-page token/component aggregation and coverage persistence)
- `lib/analysis/loader.ts` & `components/analysis/AnalysisOverviewView.tsx` (persisted route inventory and UI coverage reporting)

---

## 1. URL Canonicalization & Deduplication

`normalizePageUrl()` in `lib/db/state-machine.ts` canonicalizes every entry URL, extracted hyperlink, and final landed URL after redirects:

1. **Fragment removal:** Strips `#section` URL hash fragments.
2. **Credential stripping:** Clears embedded `username` and `password` URL userinfo components.
3. **Host & port normalization:** Lowercases protocol and hostname and strips default ports (`:80` for HTTP, `:443` for HTTPS).
4. **Trailing slash normalization:** Removes trailing slashes from non-root paths (for example, `/pricing/` normalizes to `/pricing`).
5. **Tracking parameter removal:** Drops tracking query keys (`utm_*`, `fbclid`, `gclid`, `dclid`, `msclkid`, `mc_cid`, `mc_eid`, `_ga`, `_gl`, `ref_src`).
6. **Query ordering:** Sorts remaining query key/value pairs deterministically so `?b=2&a=1` and `?a=1&b=2` collapse to the same canonical URL (`?a=1&b=2`).

Deduplication occurs at three layers:
- **Discovery classification:** `alreadyKnownUrls` and per-page `acceptedMap` collapse duplicate candidates and increment `duplicateLinksCollapsedCount`.
- **Database uniqueness:** `discovered_pages` enforces `UNIQUE (job_id, normalized_url)`.
- **Post-redirect landing check:** If navigating `/alias-pricing` redirects to `/pricing` and `/pricing` has already been inspected (`visitedFinalUrls`), `processor.ts` records `/alias-pricing` cleanly as `SKIPPED` (`DUPLICATE_REDIRECT_TARGET`) instead of duplicating `page_evidence` rows.

---

## 2. Link Classification & Prioritization

DOM extraction captures up to 60 `<a href>` candidates per page along with structural placement metadata (`inHeaderOrNav`, `inFooter`, anchor `text`, and `rel`). `classifyAndFilterCandidateLinks()` filters and ranks candidates:

| Rule / Category | Behavior | Recorded Reason / Classification |
| :--- | :--- | :--- |
| Non-HTTP(S) schemes (`mailto:`, `javascript:`, `data:`, `file:`, malformed URLs) | Blocked before normalization | `UNSUPPORTED_SCHEME` (`BLOCKED`) |
| Loopback / private IP / metadata / blocked host | Blocked via `validateUrlPolicySyntax()` | `SSRF_BLOCKED` (`BLOCKED`) |
| Third-party domain (`linkDomain !== rootNormalizedDomain`) | Separated from crawl queue | `EXTERNAL_DOMAIN` (`EXTERNAL`) |
| Static/binary assets (`.pdf`, `.zip`, `.png`, `.mp4`, etc.) | Skipped before browser navigation | `NON_HTML_ASSET` (`SKIPPED`) |
| Auth / state-changing routes (`/login`, `/logout`, `/signup`, `/checkout`, `/wp-admin`, etc.) | Skipped to avoid side effects and auth traps | `AUTH_OR_ACTION_LINK` (`SKIPPED`) |
| High-cardinality query strings (> 5 query parameters) | Skipped to prevent search/filter traps | `QUERY_EXPLOSION_GUARD` (`SKIPPED`) |
| Remaining same-site HTML candidates | Prioritized (`inHeaderOrNav` +100, non-footer +20, clean path +30, shallow path bonus, `-10` for `rel="nofollow"`) | Queued for depth-bounded inspection |

---

## 3. Controlled Crawl Limits & Dynamic Navigation Caution

Every crawl is strictly bounded and **never claims full-site exhaustiveness** (`coverageMode: "PARTIAL_CONTROLLED"`, `isExhaustive: false`):

- **Depth limit (`crawlDepth`):** Only candidates with `depth < effectiveMaxDepth` are scheduled for navigation. Deeper links are recorded in `discovered_pages` and `routeInventory` with status `SKIPPED` (`MAX_DEPTH_REACHED`).
- **Page limit (`maxPagesPerJob`):** Enforces both user request bounds and system ceiling. Excess discovered same-site links are persisted as `SKIPPED` (`MAX_PAGES_REACHED`).
- **Time budget (`timeoutMs`):** Reserves `minSynthesisReserveMs` before starting additional secondary page hops, stopping cleanly with `TIME_BUDGET_REACHED` so evidence persistence and synthesis still complete safely.
- **Resource & byte caps:** Inherits browser worker viewport count, per-navigation timeouts, downloaded-byte caps, and DOM extraction limits from the isolated Phase 8 worker.
- **Dynamic SPA caution:** Passively inspects client-side routing hints (`frameworkHint` for Next.js / Nuxt / React / Angular / Vue, `interactiveNavButtonCount` for `<nav>` buttons, and `#/` hash routes) without clicking arbitrary UI buttons or mutating state, recording dynamic routing presence explicitly in `DiscoveryCoverageSummary.limitations`.

---

## 4. Phase 8 Security Enforcement Across Every Route Hop

Route discovery cannot weaken or bypass any Phase 8 browser isolation or network control:

1. **Per-hop pre-navigation SSRF validation:** Before every secondary route navigation, `AnalysisJobProcessor` re-runs `validateTarget()` (syntax + DNS resolution against prohibited IP/IPv6 ranges) using the job's SSRF options.
2. **Post-redirect domain confinement:** If a permitted same-site URL redirects off-site (`EXTERNAL_REDIRECT_SKIPPED`), discovery records the skip and refuses to follow or extract secondary links from the external site.
3. **Egress proxy enforcement:** Actual Chromium TCP/HTTP requests inside the isolated child worker still traverse `SsrfEgressProxy` on every request and redirect hop, blocking private/loopback/metadata destinations at the network layer.
4. **Access-control respect:** Pages returning `HTTP_404`, `HTTP_403`, or login/CAPTCHA gates (`CHALLENGE_OR_AUTH_REQUIRED`) are recorded as `FAILED` in `discovered_pages` and `routeInventory` without attempting bypasses or form submissions.

---

## 5. Layout Analysis, Component Aggregation & Structured Route Inventory

Once permitted pages are captured:

- **Per-page layout classification (`inferPageLayoutType`):** Classifies pages into structural archetypes (`Pricing / Plan Matrix`, `Documentation / Article`, `Form / Contact`, `Application / Dashboard Shell`, `Landing / Marketing`, or `Content Page`).
- **Cross-page pattern synthesis (`analyzeSiteLayoutAndComponents`):** Computes `commonLayouts` and `recurringComponents` across all captured pages, flagging recurring navigation/footer chrome (`sharedShell: true`).
- **Persisted traceability:**
  - Each `discovered_pages` row stores `url`, `normalized_url`, `depth`, `status` (`COMPLETED`, `FAILED`, `SKIPPED`), `http_status`, and `error_code`.
  - Each captured `page_evidence` row links back via `discovered_page_id`.
  - `analysis_results.evidence_coverage` stores the full `DiscoveryCoverageSummary` JSON (`isExhaustive: false`, `limitsHit`, `limitations`, `layoutSummary`, and `routeInventory`).
