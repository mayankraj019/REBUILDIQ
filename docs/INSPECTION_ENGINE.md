# RebuildIQ — Website-Inspection Engine & Isolation Architecture

## 1. Architecture & Isolation Model

RebuildIQ separates website inspection across three trust boundaries:

1. **Supervisor / Job Orchestrator (`lib/jobs/`, `worker/index.ts`):**
   - Claims authenticated, owner-verified `QUEUED` jobs under concurrency & quota limits.
   - Manages durable database persistence and object storage uploads.
2. **Network-Layer SSRF Egress Proxy (`lib/inspection/egress-proxy.ts`):**
   - Runs outside the browser process on `127.0.0.1:<ephemeralPort>`.
   - Forces all Chromium HTTP and HTTPS (`CONNECT`) traffic through `--proxy-bypass-list=<-loopback>` and Playwright `context.route('**/*', ...)`.
   - Resolves DNS once via `resolveAndPinDestination()` and opens sockets directly to the pinned public IP (eliminating TOCTOU DNS rebinding).
3. **Zero-Secret Isolated Browser Child Worker (`worker/browser-worker-child.mjs`, `lib/inspection/sandbox-bridge.ts`):**
   - Spawned with an explicitly allowlisted environment (`buildIsolatedBrowserProcessEnv`): contains **zero** database URIs, `SESSION_SECRET`, `SUPABASE_SECRET_KEY`, `GEMINI_API_KEY`, or cloud credentials.
   - Chromium itself also inherits this stripped environment inside a fresh, ephemeral in-memory `BrowserContext` (`acceptDownloads: false`, `permissions: []`, `serviceWorkers: 'block'`).

---

## 2. 11-Step Inspection Workflow

1. **Authenticated & Authorized Job Intake:** `WorkerRunner` claims `QUEUED` jobs created via `POST /api/jobs`.
2. **URL Syntax & Scheme Validation:** `validateUrlPolicySyntax` permits only `http:` and `https:` on ports `80, 443, 8080, 8443` and rejects embedded `username:password@` credentials.
3. **Destination Resolution & Pinning:** `resolveAndPinDestination` resolves A/AAAA records and rejects if any IP belongs to blocked subnets, metadata endpoints, or internal service hosts.
4. **Isolated Browser Navigation:** Chromium navigates inside a fresh ephemeral context routed strictly through `SsrfEgressProxy`.
5. **Metadata Capture:** Collects page title, canonical URL, viewport geometry, and allowlisted public meta tags (`description`, `og:title`, `og:description`, `canonical`, `lang`, `charset`).
6. **Screenshot Capture & Object Storage:** Captures viewport PNG screenshots (`desktop` 1280×800, `tablet` 768×1024, `mobile` 375×812) and bounded full-page screenshots (`<= 4096px`), storing them in `StorageService` with SHA-256 hashes (never inline DB data URIs).
7. **Sanitized DOM & Style Extraction:** Evaluates visible DOM landmarks (depth `<= 15`, nodes `<= 3000`, text `<= 50,000` chars), computed typography, color swatches, spacing metrics, and components while excluding `<script>`, `<iframe>`, hidden nodes, cookies, `localStorage`, and form values.
8. **Permitted Link Discovery:** Collects normalized same-domain `http(s)` links up to `crawlDepth` and `MAX_PAGES_PER_JOB`, filtering auth/logout paths and binaries.
9. **Inaccessible Content & Failure Observation:** Records `HTTP_404`, `AUTH_REQUIRED`, `ACCESS_DENIED`, `CAPTCHA_BLOCKED`, and timeouts cleanly without attempting CAPTCHA solving or authentication bypass.
10. **Evidence & Blueprint Persistence:** Stores `DiscoveredPage`, `PageEvidence`, and `VisualScreenshot` records, and wraps sanitized evidence inside `<untrusted_web_evidence>` delimiter fences prior to blueprint synthesis.
11. **Real Progress & Completion:** Updates `progressCompletedUnits / progressTotalUnits` per completed page/viewport and finalizes idempotently via `completeJobIdempotently`.

---

## 3. Enforced Resource & Security Limits

| Control | Default Limit | Enforcement Layer |
|---|---|---|
| Allowed Schemes | `http:`, `https:` only | `validateUrlPolicySyntax`, `context.route`, `SsrfEgressProxy` |
| Allowed Ports | `80`, `443`, `8080`, `8443` | `validateUrlPolicySyntax`, `SsrfEgressProxy` |
| Redirect Hops | Max `5` hops; every target revalidated | `SsrfEgressProxy` (`Location` check) + `context.route` |
| Per-Request / Per-Job Bytes | `10 MB` / `25 MB` | `SsrfEgressProxy` stream byte counters |
| DOM Depth / Nodes / Text | `15` levels / `3,000` nodes / `50,000` chars | `browserEvaluateDomScript` + `sanitizeUntrustedText` |
| Navigation / Eval / Job Timeouts | `30s` / `10s` / `180s` | Playwright `timeout`, `Promise.race`, `AbortController` |
| Crawl Depth / Pages | `crawlDepth <= 3` (max `5`) / `<= 5` pages | `clampJobResourceLimits`, `AnalysisJobProcessor` |
| Full-Page Screenshot Height | `<= 4096px` | `browser-worker-child.mjs` / `PlaywrightSiteInspector` |
| Dialogs & Popups | Auto-dismissed / closed immediately | `page.on('dialog')`, `context.on('page')` |

---

## 4. Unsupported Destination Classes & Website Features

RebuildIQ intentionally refuses or does not inspect the following destinations and features:

### Unsupported Destination Classes
- **Loopback, Private, CGNAT, Multicast & Link-Local Networks:** `127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10`, `169.254.0.0/16`, `0.0.0.0/8`, `224.0.0.0/4`, `::1`, `fc00::/7`, `fe80::/10`, `::ffff:...` IPv4-mapped addresses.
- **Cloud Metadata Services:** `169.254.169.254`, `169.254.170.2`, `100.100.100.200`, `fd00:ec2::254`, `metadata.google.internal`, `metadata.azure.internal`.
- **Internal Infrastructure & Application Services:** Single-label hostnames, `.local`/`.internal`/`.localhost`/`.cluster.local` suffixes, and configured hosts from `APP_URL`, `NEXT_PUBLIC_SUPABASE_URL`, `DATABASE_URL`, `REDIS_URL`.
- **Non-HTTP(S) Protocols & Non-Web Ports:** `file://`, `ftp://`, `ws://`, `wss://`, `javascript:`, top-level `data:` URIs, embedded `user:pass@` URLs, and ports outside `80, 443, 8080, 8443`.

### Unsupported Website Features
- **Authenticated / Paywalled Content:** Pages returning `401`, `403`, `407`, or login walls (`AUTH_REQUIRED` / `ACCESS_DENIED`).
- **CAPTCHA & Anti-Bot Gates:** Pages guarded by reCAPTCHA, hCaptcha, Cloudflare Turnstile, or similar human-verification checks (`CAPTCHA_BLOCKED`, halted without bypass attempts).
- **File Downloads, Modals & Popups:** Browser downloads, `alert`/`confirm`/`prompt` blocking flows, service workers, and `window.open` popups.
- **Opaque Canvas/WebGL-Only UIs & Closed Shadow DOM:** Graphics rendered purely inside `<canvas>`/`WebGL` or closed shadow roots expose screenshots only and limited semantic DOM landmarks.
- **Encrypted/DRM Media & Infinite Feeds:** Protected video streams and unbounded infinite scroll beyond `4096px` full-page / `25 MB` transfer caps.
