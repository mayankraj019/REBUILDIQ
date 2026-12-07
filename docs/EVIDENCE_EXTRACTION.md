# RebuildIQ Evidence-Extraction Pipeline

RebuildIQ's browser inspection pipeline analyzes captured DOM, computed styles, viewport renders, and safe in-page UI probes to produce a Zod-validated, provenance-tracked representation of a public website's observable design (`PageExtractedEvidenceSchema` and `SiteExtractedEvidenceSchema` in `lib/inspection/evidence-schema.ts`).

---

## 1. Architecture & Pipeline Flow

1. **In-Browser Extraction (`lib/inspection/extractor.ts` & `worker/browser-worker-child.mjs`):**
   - `browserEvaluateDomScript()` / `browserExtractDom()` traverses visible DOM elements (`maxDepth: 15`, `maxNodes: 3000`), ignoring hidden elements (`display: none`, `visibility: hidden`, `opacity: 0`, `aria-hidden="true"`).
   - `browserEvaluateResponsiveSnapshotScript()` / `browserExtractResponsiveSnapshot()` executes inside each configured viewport (`desktop` `1280x800`, `tablet` `768x1024`, `mobile` `375x812`) right after resizing Playwright to measure layout shifts, scroll overflow, visible header links, `h1` size, and CSS Grid column changes.
   - `probePlaywrightSafeInteractions()` / `probeSafeVisibleInteractions()` runs **after** initial DOM and PNG screenshot capture on read-only disclosures/tabs (`details > summary`, `[role="tab"]`, `button[aria-expanded][aria-controls]`), strictly excluding `<a href>` navigation, `<form>` submission, and auth/commerce/destructive labels.
2. **Per-Page Validation & Provenance (`lib/inspection/evidence-extractor.ts`):**
   - `buildPageExtractedEvidence()` normalizes raw browser metrics, attaches `provenance` (`{ pageUrl, elementTag, selectorHint }`) to every finding, labels `measurementKind`, generates explicit `UncertaintyNote` entries for missing/unobservable facts, validates with `PageExtractedEvidenceSchema.parse()`, and persists the structured snapshot to object storage (`domSnapshotStorageKey`).
3. **Cross-Page Design Synthesis (`synthesizeSiteExtractedEvidence` & `lib/inspection/playwright-backend.ts`):**
   - Merges dominant colors, font hierarchy, measured spacing stops, layout widths, grid/flex containers, header/footer patterns, buttons, form controls, media references, responsive viewport comparisons, and interactions across all accessible routes.
   - Matches repeated patterns across pages (`pagesPresent.size >= 2` in multi-page crawls, or landmark header/footer shells on single-page scans) into `sharedComponents`, while placing route-unique bands into `pageSpecificSections`.
   - Validates the combined output via `SiteExtractedEvidenceSchema.parse()`, stores `extracted-evidence.json` in object storage, persists `designTokenSummary.siteEvidence` in `analysis_results`, and feeds `blueprint_artifacts` strictly from observed measurements rather than hardcoded defaults.

---

## 2. Directly Observed vs Derived / Inferred Classification

Every item in `SiteExtractedEvidence` explicitly carries a `measurementKind` (or `classification`) differentiating direct measurements from interpretations:

| Extracted Dimension | Directly Observed (`EXACT_COMPUTED` / `EXACT_DOM`) | Derived Estimate / Inferred (`DERIVED_ESTIMATE` / `INFERRED_PATTERN`) |
| :--- | :--- | :--- |
| **Colors** | Computed `backgroundColor`, `color`, `borderTopColor` (hex & rgb), element hit count, first-seen element `selectorHint` (`EXACT_COMPUTED`) | Normalized `frequencyPercent` share and `semanticRoleEstimate` such as `canvas-surface-estimate` or `interactive-accent-estimate` (`DERIVED_ESTIMATE`) |
| **Typography** | Computed `fontFamily`, `fontSize`, `fontWeight`, `lineHeight`, `letterSpacing`, `document.fonts.check()` status, sample text & selector provenance (`EXACT_COMPUTED`) | Role grouping labels (`Heading 1..4`, `Body`, `Nav Link`, `Action / Button`, `Form Label / Input`) (`EXACT_COMPUTED` + `fontStatus` uncertainty check) |
| **Spacing & Layout Widths** | Computed `paddingTop`, `paddingLeft`, `marginBottom`, `gap`, `maxWidth`, and `getBoundingClientRect().width` on rendered containers (`EXACT_COMPUTED`) | `isFullBleedEstimate` (`renderedWidth >= viewportWidth - 2`) and consolidated `spacingScale` stops sorted by pixel value |
| **Grid & Flexbox Structures** | Computed `display` (`grid`/`flex`), `gridTemplateColumns`, `flexDirection`, `flexWrap`, `justifyContent`, `alignItems`, `gap`, child count, rendered `boundingBox` (`EXACT_COMPUTED`) | `trackCountEstimate` derived by splitting `gridTemplateColumns` track tokens |
| **Header / Nav & Footers** | Element `position`, `widthPx`, `heightPx`, nav link count/labels/hrefs, search control/mobile toggle cues, embedded form presence, copyright preview (`EXACT_DOM`) | Footer `columnCountEstimate` derived from grid track count or direct child layout count |
| **Buttons & Form Controls** | Tag, `type`, label, disabled flag, computed button background/text/border/radius/padding/fontSize; form `method`, `action` presence, control `inputType`/`placeholder`/`required`/`name` — **never input values** (`EXACT_COMPUTED` / `EXACT_DOM`) | Button `variantEstimate` (`primary`, `secondary`, `ghost`, `uncertain`) and explicit `backendBehaviorObservable: false` |
| **Reusable Components & Sections** | Semantic DOM landmarks (`HeaderNav`, `Footer`, `TabGroup`, `AccordionDisclosure`, `DialogModal`) and section geometry/signatures (`EXACT_DOM`) | `RepeatedCardGroup` inferred from `>= 2` sibling children sharing child tag structure; `sectionRoleEstimate`; cross-page `consistencyScore` (`INFERRED_PATTERN`) |
| **Media References** | Tag (`img`/`svg`/`video`), sanitized public `src`, `alt` / missing-`alt` flag, `renderedWidthPx`/`HeightPx`, `naturalWidthPx`/`HeightPx`, `loaded`, `loadingAttr` (`EXACT_DOM`) | `roleEstimate` (`icon`, `logo_or_brand`, `content_media`, `uncertain`) |
| **Responsive Layouts** | Per-viewport `viewportWidth`, `viewportHeight`, `documentScrollWidth`, `hasHorizontalOverflow`, `h1FontSize`, `headerHeightPx`, visible nav link count, `gridColumnSignatures`, `mobileToggleVisible` (`EXACT_COMPUTED`) | Cross-viewport `observedShifts` summary comparing desktop/tablet/mobile measurements |
| **Visible Interactions** | Before/after attribute & visibility deltas on safe read-only probes (`SAFE_STATE_PROBED`: `aria-expanded`, `aria-selected`, `details.open`, `aria-controls` panel visibility) (`EXACT_DOM`) | Passive DOM catalog entries (`PASSIVE_CATALOG_ONLY`, `stateChanged: null`) for navigation links, forms, and unprobed controls (`INFERRED_PATTERN`) |

---

## 3. Non-Fabrication & Explicit Uncertainty Reporting

RebuildIQ explicitly refuses to synthesize unobservable artifacts and surfaces uncertainty notes (`UncertaintyNote`) whenever gaps occur:

- **`INACCESSIBLE_CSS`:** Cross-origin stylesheets restricting `CSSRule` access are counted without guessing inactive pseudo-states or external media queries.
- **`FONT_LOADING`:** Reports unconfirmed custom fonts separately from `CONFIRMED_WEB_FONT` when `document.fonts.check()` indicates system fallback or unloaded faces.
- **`MISSING_ALT` & `INCOMPLETE_MEDIA`:** Flags images missing `alt` attributes or failing to finish loading (`naturalWidth === 0`) without guessing image contents.
- **`RESPONSIVE_BREAKPOINT_GAP`:** Documents exactly which viewport dimensions were measured and avoids inventing unmeasured CSS media-query breakpoints.
- **`UNPROBED_INTERACTION` & `BACKEND_UNOBSERVABLE`:** Logs unclicked triggers cleanly with `stateChanged: null`, reads zero sensitive input values, and marks form backend behavior as unobservable.
- **`EMPTY_OR_MINIMAL_DOM`:** Gracefully validates minimal/empty pages (`domNodeCount < 3`) with empty arrays rather than fabricating palette colors, components, or spacing stops.
