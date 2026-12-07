import { z } from 'zod';

export const MeasurementKindSchema = z.enum([
  'EXACT_COMPUTED',
  'EXACT_DOM',
  'DERIVED_ESTIMATE',
  'INFERRED_PATTERN',
]);
export type MeasurementKind = z.infer<typeof MeasurementKindSchema>;

export const ConfidenceLevelSchema = z.enum(['HIGH', 'MEDIUM', 'LOW']);
export type ConfidenceLevel = z.infer<typeof ConfidenceLevelSchema>;

export const EvidenceProvenanceSchema = z.object({
  pageUrl: z.string().min(1),
  elementTag: z.string().min(1).max(32),
  selectorHint: z.string().min(1).max(160),
  viewport: z.string().max(24).optional(),
});
export type EvidenceProvenance = z.infer<typeof EvidenceProvenanceSchema>;

export const ExtractedColorEvidenceSchema = z.object({
  hex: z.string().min(4).max(20),
  rgb: z.string().max(40).optional(),
  usage: z.string().max(120),
  property: z.enum(['background-color', 'color', 'border-color']),
  hitCount: z.number().int().min(1),
  frequencyPercent: z.number().min(0).max(100),
  semanticRoleEstimate: z.string().max(60),
  measurementKind: MeasurementKindSchema,
  provenance: EvidenceProvenanceSchema,
});
export type ExtractedColorEvidence = z.infer<typeof ExtractedColorEvidenceSchema>;

export const ExtractedTypographyEvidenceSchema = z.object({
  role: z.string().min(1).max(40),
  fontFamily: z.string().min(1).max(160),
  fontSize: z.string().max(30),
  fontWeight: z.string().max(30),
  lineHeight: z.string().max(30),
  letterSpacing: z.string().max(30).optional(),
  sampleText: z.string().max(100).optional(),
  fontStatus: z.enum(['CONFIRMED_WEB_FONT', 'SYSTEM_OR_UNCONFIRMED']),
  measurementKind: MeasurementKindSchema,
  provenance: EvidenceProvenanceSchema,
});
export type ExtractedTypographyEvidence = z.infer<typeof ExtractedTypographyEvidenceSchema>;

export const ExtractedSpacingEvidenceSchema = z.object({
  token: z.string().min(1).max(60),
  property: z.string().max(40),
  value: z.string().max(30),
  valuePx: z.number().nullable(),
  context: z.string().max(60),
  measurementKind: MeasurementKindSchema,
  provenance: EvidenceProvenanceSchema,
});
export type ExtractedSpacingEvidence = z.infer<typeof ExtractedSpacingEvidenceSchema>;

export const LayoutWidthEvidenceSchema = z.object({
  elementTag: z.string().max(32),
  selectorHint: z.string().max(160),
  renderedWidthPx: z.number().min(0),
  cssMaxWidth: z.string().max(40),
  isFullBleedEstimate: z.boolean(),
  measurementKind: MeasurementKindSchema,
  provenance: EvidenceProvenanceSchema,
});
export type LayoutWidthEvidence = z.infer<typeof LayoutWidthEvidenceSchema>;

export const GridFlexStructureEvidenceSchema = z.object({
  display: z.enum(['grid', 'inline-grid', 'flex', 'inline-flex']),
  elementTag: z.string().max(32),
  selectorHint: z.string().max(160),
  childCount: z.number().int().min(0),
  gridTemplateColumns: z.string().max(160).nullable(),
  trackCountEstimate: z.number().int().min(1).nullable(),
  flexDirection: z.string().max(30).nullable(),
  flexWrap: z.string().max(30).nullable(),
  justifyContent: z.string().max(40).nullable(),
  alignItems: z.string().max(40).nullable(),
  gap: z.string().max(40).nullable(),
  boundingBox: z.object({
    width: z.number().min(0),
    height: z.number().min(0),
  }),
  measurementKind: MeasurementKindSchema,
  provenance: EvidenceProvenanceSchema,
});
export type GridFlexStructureEvidence = z.infer<typeof GridFlexStructureEvidenceSchema>;

export const HeaderNavPatternSchema = z.object({
  elementTag: z.string().max(32),
  selectorHint: z.string().max(160),
  position: z.string().max(30),
  widthPx: z.number().min(0),
  heightPx: z.number().min(0),
  navLinkCount: z.number().int().min(0),
  navLinks: z.array(
    z.object({
      label: z.string().max(80),
      href: z.string().max(500),
    })
  ),
  hasSearchControl: z.boolean(),
  hasMobileToggleCue: z.boolean(),
  measurementKind: MeasurementKindSchema,
  provenance: EvidenceProvenanceSchema,
});
export type HeaderNavPattern = z.infer<typeof HeaderNavPatternSchema>;

export const FooterPatternSchema = z.object({
  elementTag: z.string().max(32),
  selectorHint: z.string().max(160),
  widthPx: z.number().min(0),
  heightPx: z.number().min(0),
  columnCountEstimate: z.number().int().min(1),
  linkCount: z.number().int().min(0),
  hasFormOrNewsletter: z.boolean(),
  copyrightTextPreview: z.string().max(160).nullable(),
  measurementKind: MeasurementKindSchema,
  provenance: EvidenceProvenanceSchema,
});
export type FooterPattern = z.infer<typeof FooterPatternSchema>;

export const ButtonControlEvidenceSchema = z.object({
  label: z.string().max(80),
  elementTag: z.string().max(32),
  typeAttr: z.string().max(32).nullable(),
  selectorHint: z.string().max(160),
  backgroundColor: z.string().max(24).nullable(),
  color: z.string().max(24).nullable(),
  borderColor: z.string().max(24).nullable(),
  borderRadius: z.string().max(30).nullable(),
  padding: z.string().max(40).nullable(),
  fontSize: z.string().max(24).nullable(),
  disabled: z.boolean(),
  variantEstimate: z.enum(['primary', 'secondary', 'ghost', 'uncertain']),
  measurementKind: MeasurementKindSchema,
  provenance: EvidenceProvenanceSchema,
});
export type ButtonControlEvidence = z.infer<typeof ButtonControlEvidenceSchema>;

export const FormControlItemSchema = z.object({
  controlTag: z.string().max(24),
  inputType: z.string().max(32),
  labelText: z.string().max(100).nullable(),
  placeholder: z.string().max(100).nullable(),
  required: z.boolean(),
  nameAttr: z.string().max(64).nullable(),
});
export type FormControlItem = z.infer<typeof FormControlItemSchema>;

export const FormEvidenceSchema = z.object({
  formSelectorHint: z.string().max(160),
  methodAttribute: z.string().max(16).nullable(),
  actionAttributePresent: z.boolean(),
  submitButtonLabel: z.string().max(80).nullable(),
  controls: z.array(FormControlItemSchema),
  backendBehaviorObservable: z.literal(false),
  measurementKind: MeasurementKindSchema,
  provenance: EvidenceProvenanceSchema,
});
export type FormEvidence = z.infer<typeof FormEvidenceSchema>;

export const MediaReferenceEvidenceSchema = z.object({
  mediaType: z.enum(['img', 'svg', 'video']),
  src: z.string().max(500).nullable(),
  alt: z.string().max(160).nullable(),
  hasMissingAlt: z.boolean(),
  renderedWidthPx: z.number().min(0),
  renderedHeightPx: z.number().min(0),
  naturalWidthPx: z.number().min(0).nullable(),
  naturalHeightPx: z.number().min(0).nullable(),
  loaded: z.boolean().nullable(),
  loadingAttr: z.string().max(24).nullable(),
  roleEstimate: z.enum(['icon', 'logo_or_brand', 'content_media', 'uncertain']),
  measurementKind: MeasurementKindSchema,
  provenance: EvidenceProvenanceSchema,
});
export type MediaReferenceEvidence = z.infer<typeof MediaReferenceEvidenceSchema>;

export const ResponsiveViewportLayoutSchema = z.object({
  viewport: z.string().max(24),
  viewportWidth: z.number().int().min(1),
  viewportHeight: z.number().int().min(1),
  documentScrollWidth: z.number().min(0),
  documentScrollHeight: z.number().min(0),
  hasHorizontalOverflow: z.boolean(),
  h1FontSize: z.string().max(24).nullable(),
  headerHeightPx: z.number().min(0).nullable(),
  headerNavLinkVisibleCount: z.number().int().min(0),
  mainWidthPx: z.number().min(0).nullable(),
  gridColumnSignatures: z.array(z.string().max(120)),
  mobileToggleVisible: z.boolean(),
  measurementKind: z.literal('EXACT_COMPUTED'),
});
export type ResponsiveViewportLayout = z.infer<typeof ResponsiveViewportLayoutSchema>;

export const VisibleInteractionEvidenceSchema = z.object({
  elementTag: z.string().max(32),
  selectorHint: z.string().max(160),
  triggerLabel: z.string().max(100),
  interactionKind: z.enum([
    'disclosure',
    'tab',
    'accordion',
    'focusable',
    'link_or_form',
    'uncertain',
  ]),
  probeMode: z.enum(['SAFE_STATE_PROBED', 'FOCUS_PROBED', 'PASSIVE_CATALOG_ONLY']),
  observedOutcome: z.string().max(240),
  stateChanged: z.boolean().nullable(),
  measurementKind: MeasurementKindSchema,
  provenance: EvidenceProvenanceSchema,
});
export type VisibleInteractionEvidence = z.infer<typeof VisibleInteractionEvidenceSchema>;

export const ReusableVisualComponentSchema = z.object({
  componentName: z.string().max(80),
  patternKind: z.enum([
    'header_nav',
    'footer',
    'card_grid',
    'data_table',
    'form_section',
    'tab_group',
    'accordion_disclosure',
    'dialog_modal',
    'hero_banner',
    'generic_repeated_block',
  ]),
  repeatCount: z.number().int().min(1),
  classification: z.enum(['EXACT_DOM', 'INFERRED_PATTERN']),
  confidence: ConfidenceLevelSchema,
  description: z.string().max(240),
  componentSignature: z.string().max(160),
  provenance: EvidenceProvenanceSchema,
});
export type ReusableVisualComponent = z.infer<typeof ReusableVisualComponentSchema>;

export const PageSectionEvidenceSchema = z.object({
  sectionKey: z.string().max(120),
  elementTag: z.string().max(32),
  selectorHint: z.string().max(160),
  headingText: z.string().max(120).nullable(),
  sectionRoleEstimate: z.string().max(60),
  childCount: z.number().int().min(0),
  boundingBox: z.object({
    width: z.number().min(0),
    height: z.number().min(0),
  }),
  componentSignature: z.string().max(160),
  measurementKind: MeasurementKindSchema,
  provenance: EvidenceProvenanceSchema,
});
export type PageSectionEvidence = z.infer<typeof PageSectionEvidenceSchema>;

export const UncertaintyNoteSchema = z.object({
  category: z.enum([
    'INACCESSIBLE_CSS',
    'FONT_LOADING',
    'MISSING_ALT',
    'INCOMPLETE_MEDIA',
    'UNPROBED_INTERACTION',
    'RESPONSIVE_BREAKPOINT_GAP',
    'BACKEND_UNOBSERVABLE',
    'EMPTY_OR_MINIMAL_DOM',
    'HIDDEN_OR_GATED_CONTENT',
  ]),
  message: z.string().max(320),
  affectedScope: z.string().max(160),
});
export type UncertaintyNote = z.infer<typeof UncertaintyNoteSchema>;

export const PageExtractedEvidenceSchema = z.object({
  schemaVersion: z.literal('1.0.0'),
  pageUrl: z.string().min(1),
  pageTitle: z.string().max(300),
  extractedAt: z.string(),
  viewportDefault: z.object({
    width: z.number().int().min(1),
    height: z.number().int().min(1),
  }),
  colors: z.array(ExtractedColorEvidenceSchema),
  typography: z.array(ExtractedTypographyEvidenceSchema),
  spacing: z.array(ExtractedSpacingEvidenceSchema),
  layoutWidths: z.array(LayoutWidthEvidenceSchema),
  gridAndFlexStructures: z.array(GridFlexStructureEvidenceSchema),
  headerPatterns: z.array(HeaderNavPatternSchema),
  footerPatterns: z.array(FooterPatternSchema),
  buttons: z.array(ButtonControlEvidenceSchema),
  formControls: z.array(FormEvidenceSchema),
  reusableComponents: z.array(ReusableVisualComponentSchema),
  mediaReferences: z.array(MediaReferenceEvidenceSchema),
  responsiveLayouts: z.array(ResponsiveViewportLayoutSchema),
  visibleInteractions: z.array(VisibleInteractionEvidenceSchema),
  pageSections: z.array(PageSectionEvidenceSchema),
  uncertainties: z.array(UncertaintyNoteSchema),
});
export type PageExtractedEvidence = z.infer<typeof PageExtractedEvidenceSchema>;

export const SharedComponentCrossPageSchema = z.object({
  componentName: z.string().max(80),
  componentSignature: z.string().max(160),
  patternKind: z.string().max(40),
  pageCount: z.number().int().min(1),
  totalPagesInspected: z.number().int().min(1),
  consistencyScore: z.number().min(0).max(1),
  pagesPresent: z.array(z.string()),
  classification: z.enum(['EXACT_DOM', 'INFERRED_PATTERN']),
  provenanceList: z.array(EvidenceProvenanceSchema),
});
export type SharedComponentCrossPage = z.infer<typeof SharedComponentCrossPageSchema>;

export const SiteExtractedEvidenceSchema = z.object({
  schemaVersion: z.literal('1.0.0'),
  normalizedDomain: z.string().min(1),
  pageCount: z.number().int().min(1),
  viewportsTested: z.array(z.string()),
  dominantColors: z.array(ExtractedColorEvidenceSchema),
  typographyHierarchy: z.array(ExtractedTypographyEvidenceSchema),
  spacingScale: z.array(ExtractedSpacingEvidenceSchema),
  layoutWidths: z.array(LayoutWidthEvidenceSchema),
  gridAndFlexStructures: z.array(GridFlexStructureEvidenceSchema),
  headerPatterns: z.array(HeaderNavPatternSchema),
  footerPatterns: z.array(FooterPatternSchema),
  buttons: z.array(ButtonControlEvidenceSchema),
  formControls: z.array(FormEvidenceSchema),
  reusableComponents: z.array(ReusableVisualComponentSchema),
  mediaReferences: z.array(MediaReferenceEvidenceSchema),
  responsiveComparison: z.object({
    viewportsTested: z.array(z.string()),
    byViewport: z.array(
      z.object({
        viewport: z.string(),
        pageUrl: z.string(),
        layout: ResponsiveViewportLayoutSchema,
      })
    ),
    observedShifts: z.array(z.string().max(240)),
  }),
  visibleInteractions: z.array(VisibleInteractionEvidenceSchema),
  sharedComponents: z.array(SharedComponentCrossPageSchema),
  pageSpecificSections: z.array(
    z.object({
      pageUrl: z.string(),
      pageTitle: z.string(),
      sections: z.array(PageSectionEvidenceSchema),
    })
  ),
  directVsInferredManifest: z.object({
    exactComputedCount: z.number().int().min(0),
    exactDomCount: z.number().int().min(0),
    derivedEstimateCount: z.number().int().min(0),
    inferredPatternCount: z.number().int().min(0),
    unobservableBoundaries: z.array(z.string()),
  }),
  uncertainties: z.array(UncertaintyNoteSchema),
});
export type SiteExtractedEvidence = z.infer<typeof SiteExtractedEvidenceSchema>;
