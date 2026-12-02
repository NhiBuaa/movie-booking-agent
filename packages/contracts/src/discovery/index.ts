import { z } from 'zod';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const SAFE_ID_RE = /^[a-zA-Z0-9._:-]{1,128}$/;
const PII_LIKE_RE = /(@[^\s]+\.[^\s]+|https?:\/\/|\+?\d[\d\s-]{7,}\d)/i;

export const DiscoveryExecutionMode = {
  BROWSE: 'BROWSE',
  HYBRID: 'HYBRID',
  LEXICAL: 'LEXICAL',
  SOURCE_FALLBACK: 'SOURCE_FALLBACK',
} as const;
export type DiscoveryExecutionMode =
  (typeof DiscoveryExecutionMode)[keyof typeof DiscoveryExecutionMode];

export const DiscoveryExecutionModeSchema = z.enum([
  DiscoveryExecutionMode.BROWSE,
  DiscoveryExecutionMode.HYBRID,
  DiscoveryExecutionMode.LEXICAL,
  DiscoveryExecutionMode.SOURCE_FALLBACK,
]);

export const DiscoveryCompleteness = {
  COMPLETE: 'COMPLETE',
  PARTIAL: 'PARTIAL',
} as const;
export type DiscoveryCompleteness =
  (typeof DiscoveryCompleteness)[keyof typeof DiscoveryCompleteness];

export const DiscoveryCompletenessSchema = z.enum([
  DiscoveryCompleteness.COMPLETE,
  DiscoveryCompleteness.PARTIAL,
]);

export const DiscoveryIssueCode = {
  CATALOG_DEGRADED: 'CATALOG_DEGRADED',
  CATALOG_UNAVAILABLE: 'CATALOG_UNAVAILABLE',
  CORE_DEGRADED: 'CORE_DEGRADED',
  SCHEDULE_UNAVAILABLE: 'SCHEDULE_UNAVAILABLE',
  COMMUNITY_DEGRADED: 'COMMUNITY_DEGRADED',
  REVIEWS_UNAVAILABLE: 'REVIEWS_UNAVAILABLE',
  SEARCH_INDEX_DEGRADED: 'SEARCH_INDEX_DEGRADED',
  INDEX_UNAVAILABLE: 'INDEX_UNAVAILABLE',
  SEMANTIC_UNAVAILABLE: 'SEMANTIC_UNAVAILABLE',
  SEMANTIC_GATE_PENDING: 'SEMANTIC_GATE_PENDING',
  IDENTITY_UNCONFIRMED: 'IDENTITY_UNCONFIRMED',
  PERSONALIZATION_EXPIRED: 'PERSONALIZATION_EXPIRED',
  PERSONALIZATION_UNAVAILABLE: 'PERSONALIZATION_UNAVAILABLE',
  PERSONALIZATION_UNCONFIRMED: 'PERSONALIZATION_UNCONFIRMED',
  PRICE_UNCONFIRMED: 'PRICE_UNCONFIRMED',
  RESULT_INCOMPLETE: 'RESULT_INCOMPLETE',
} as const;
export type DiscoveryIssueCode =
  (typeof DiscoveryIssueCode)[keyof typeof DiscoveryIssueCode];

export const DiscoveryIssueCodeSchema = z.enum([
  DiscoveryIssueCode.CATALOG_DEGRADED,
  DiscoveryIssueCode.CATALOG_UNAVAILABLE,
  DiscoveryIssueCode.CORE_DEGRADED,
  DiscoveryIssueCode.SCHEDULE_UNAVAILABLE,
  DiscoveryIssueCode.COMMUNITY_DEGRADED,
  DiscoveryIssueCode.REVIEWS_UNAVAILABLE,
  DiscoveryIssueCode.SEARCH_INDEX_DEGRADED,
  DiscoveryIssueCode.INDEX_UNAVAILABLE,
  DiscoveryIssueCode.SEMANTIC_UNAVAILABLE,
  DiscoveryIssueCode.SEMANTIC_GATE_PENDING,
  DiscoveryIssueCode.IDENTITY_UNCONFIRMED,
  DiscoveryIssueCode.PERSONALIZATION_EXPIRED,
  DiscoveryIssueCode.PERSONALIZATION_UNAVAILABLE,
  DiscoveryIssueCode.PERSONALIZATION_UNCONFIRMED,
  DiscoveryIssueCode.PRICE_UNCONFIRMED,
  DiscoveryIssueCode.RESULT_INCOMPLETE,
]);

export const PersonalizationScopeType = {
  PUBLIC: 'PUBLIC',
  GUEST: 'GUEST',
  ACCOUNT: 'ACCOUNT',
} as const;
export type PersonalizationScopeType =
  (typeof PersonalizationScopeType)[keyof typeof PersonalizationScopeType];

export const PersonalizationScopeTypeSchema = z.enum([
  PersonalizationScopeType.PUBLIC,
  PersonalizationScopeType.GUEST,
  PersonalizationScopeType.ACCOUNT,
]);

export const MovieReleaseStatusSchema = z.enum([
  'NOW_SHOWING',
  'COMING_SOON',
  'ENDED',
  'UNPUBLISHED',
]);

export const ShowtimeAvailabilityStateSchema = z.enum([
  'AVAILABLE',
  'FEW_LEFT',
  'SOLD_OUT',
  'SALES_STOPPED',
  'UNKNOWN',
]);

export const ShowtimeSalesStateSchema = z.enum([
  'OPEN',
  'CLOSED',
  'CANCELLED',
]);

export const DiscoverySortSchema = z.enum([
  'RELEVANCE',
  'SHOWTIME_ASC',
  'RATING_DESC',
]);

export const DiscoveryQuerySchema = z
  .strictObject({
    query: z.string().trim().max(200).optional(),
    localDate: z.string().regex(DATE_RE, 'localDate must match YYYY-MM-DD').optional(),
    timeFrom: z.string().regex(TIME_RE, 'timeFrom must match HH:mm').optional(),
    timeTo: z.string().regex(TIME_RE, 'timeTo must match HH:mm').optional(),
    cinemaId: z.string().trim().regex(SAFE_ID_RE).optional(),
    city: z.string().trim().min(1).max(64).optional(),
    genre: z.string().trim().min(1).max(64).optional(),
    format: z.string().trim().min(1).max(32).optional(),
    releaseStatus: MovieReleaseStatusSchema.optional(),
    sort: DiscoverySortSchema.optional(),
    cursor: z.string().min(1).max(512).optional(),
    limit: z.number().int().min(1).max(50).optional(),
  })
  .superRefine((val, ctx) => {
    if ((val.timeFrom !== undefined || val.timeTo !== undefined) && !val.localDate) {
      ctx.addIssue({
        code: 'custom',
        path: ['localDate'],
        message: 'localDate is required before filtering by timeFrom or timeTo.',
      });
    }
    if (val.timeFrom !== undefined && val.timeTo !== undefined && val.timeFrom > val.timeTo) {
      ctx.addIssue({
        code: 'custom',
        path: ['timeTo'],
        message: 'timeTo must be equal to or later than timeFrom.',
      });
    }
  });
export type DiscoveryQuery = z.infer<typeof DiscoveryQuerySchema>;

export const MovieRatingSummarySchema = z.object({
  averageScore: z.number().min(1).max(5).nullable(),
  totalReviews: z.number().int().min(0),
  sourceStatus: z.enum(['AVAILABLE', 'UNAVAILABLE']),
});
export type MovieRatingSummary = z.infer<typeof MovieRatingSummarySchema>;

export const PublicShowtimeSnippetSchema = z.object({
  showtimeId: z.string().regex(SAFE_ID_RE),
  movieId: z.string().regex(SAFE_ID_RE).optional(),
  cinemaId: z.string().regex(SAFE_ID_RE),
  cinemaName: z.string().min(1).max(160),
  auditoriumId: z.string().regex(SAFE_ID_RE).optional(),
  auditoriumName: z.string().min(1).max(120).optional(),
  startTime: z.string().datetime({ offset: true }),
  localDate: z.string().regex(DATE_RE),
  localTime: z.string().regex(TIME_RE),
  timezone: z.string().min(1).max(64).optional(),
  format: z.string().min(1).max(32),
  basePriceVnd: z.number().int().nonnegative().nullable(),
  priceConfirmed: z.boolean(),
  availableSeatsCount: z.number().int().nonnegative().nullable(),
  availabilityState: ShowtimeAvailabilityStateSchema,
  salesState: ShowtimeSalesStateSchema,
  offerRevision: z.number().int().positive().optional(),
  bookingCutoffAt: z.string().datetime({ offset: true }).optional(),
});
export type PublicShowtimeSnippet = z.infer<typeof PublicShowtimeSnippetSchema>;

export const DiscoveryMovieCardSchema = z.object({
  movieId: z.string().regex(SAFE_ID_RE),
  slug: z.string().min(1).max(160),
  title: z.string().min(1).max(200),
  originalTitle: z.string().min(1).max(200).optional(),
  synopsis: z.string().max(2000).optional(),
  genres: z.array(z.string().min(1).max(64)),
  durationMinutes: z.number().int().positive(),
  ageRating: z.string().min(1).max(16),
  releaseStatus: MovieReleaseStatusSchema,
  releaseDate: z.string().regex(DATE_RE).optional(),
  posterUrl: z.string().min(1).max(512).optional(),
  backdropUrl: z.string().min(1).max(512).optional(),
  formats: z.array(z.string().min(1).max(32)),
  matchingShowtimesCount: z.number().int().nonnegative().optional(),
  ratingSummary: MovieRatingSummarySchema.optional(),
  nextShowtime: PublicShowtimeSnippetSchema.nullable().optional(),
  matchReason: z
    .enum([
      'EXACT_TITLE',
      'EXACT_ALIAS',
      'LEXICAL',
      'SEMANTIC',
      'FILTER_MATCH',
      'POPULAR_FALLBACK',
    ])
    .optional(),
  personalizedScoreApplied: z.boolean().optional(),
  catalogVersion: z.number().int().positive().optional(),
});
export type DiscoveryMovieCard = z.infer<typeof DiscoveryMovieCardSchema>;

export const DiscoveryPageSchema = z.object({
  items: z.array(DiscoveryMovieCardSchema),
  executionMode: DiscoveryExecutionModeSchema,
  completeness: DiscoveryCompletenessSchema,
  issues: z.array(DiscoveryIssueCodeSchema),
  nextCursor: z.string().min(1).max(512).nullable(),
  totalEstimate: z.number().int().nonnegative().nullable().optional(),
  scopeMarker: z.string().min(1).max(128),
  stateRevision: z.number().int().nonnegative(),
  personalizationApplied: z.boolean(),
  cursorResetReason: z.enum(['RESULT_SET_CHANGED', 'CURSOR_EXPIRED']).optional(),
});
export type DiscoveryPage = z.infer<typeof DiscoveryPageSchema>;

export const MovieMediaItemSchema = z.object({
  mediaId: z.string().regex(SAFE_ID_RE),
  movieId: z.string().regex(SAFE_ID_RE),
  mediaType: z.enum(['TRAILER', 'TEASER', 'POSTER', 'STILL', 'BACKDROP']),
  title: z.string().min(1).max(200),
  url: z.string().min(1).max(512),
  thumbnailUrl: z.string().min(1).max(512).optional(),
  durationSeconds: z.number().int().positive().optional(),
  aspectRatio: z.string().max(32).optional(),
  sortOrder: z.number().int().nonnegative(),
});
export type MovieMediaItem = z.infer<typeof MovieMediaItemSchema>;

export const DiscoveryMovieDetailDtoSchema = DiscoveryMovieCardSchema.extend({
  director: z.string().max(160).optional(),
  cast: z.array(z.string().min(1).max(120)).optional(),
  language: z.string().max(64).optional(),
  subtitles: z.string().max(64).optional(),
  trailerUrl: z.string().max(512).optional(),
  media: z.array(MovieMediaItemSchema).optional(),
});
export type DiscoveryMovieDetailDto = z.infer<typeof DiscoveryMovieDetailDtoSchema>;

export const DiscoveryCinemaSummaryDtoSchema = z.object({
  cinemaId: z.string().regex(SAFE_ID_RE),
  slug: z.string().min(1).max(160),
  name: z.string().min(1).max(160),
  brand: z.string().max(64).optional(),
  city: z.string().min(1).max(64),
  district: z.string().max(64).optional(),
  address: z.string().min(1).max(320),
  timezone: z.string().min(1).max(64),
  imageUrl: z.string().max(512).optional(),
  amenities: z.array(z.string().min(1).max(64)),
  formats: z.array(z.string().min(1).max(32)),
  auditoriumCount: z.number().int().nonnegative().optional(),
  activeShowtimesCount: z.number().int().nonnegative().optional(),
});
export type DiscoveryCinemaSummaryDto = z.infer<typeof DiscoveryCinemaSummaryDtoSchema>;

export const DiscoveryCinemaDetailDtoSchema = DiscoveryCinemaSummaryDtoSchema.extend({
  galleryUrls: z.array(z.string().min(1).max(512)).optional(),
  showtimes: z.array(PublicShowtimeSnippetSchema),
  movies: z.array(DiscoveryMovieCardSchema).optional(),
  issues: z.array(DiscoveryIssueCodeSchema).optional(),
});
export type DiscoveryCinemaDetailDto = z.infer<typeof DiscoveryCinemaDetailDtoSchema>;

export const PublicReviewDtoSchema = z.object({
  reviewId: z.string().regex(SAFE_ID_RE),
  movieId: z.string().regex(SAFE_ID_RE),
  authorDisplayName: z.string().min(1).max(100),
  rating: z.number().int().min(1).max(5),
  title: z.string().max(160).optional(),
  body: z.string().min(1).max(4000),
  hasSpoiler: z.boolean(),
  spoilerLabel: z.string().max(120).optional(),
  isVerifiedTicket: z.boolean(),
  publishedAt: z.string().datetime({ offset: true }),
  updatedAt: z.string().datetime({ offset: true }).optional(),
});
export type PublicReviewDto = z.infer<typeof PublicReviewDtoSchema>;

export const PublicReviewsPageSchema = z.object({
  movieId: z.string().regex(SAFE_ID_RE),
  ratingSummary: MovieRatingSummarySchema,
  reviews: z.array(PublicReviewDtoSchema),
  nextCursor: z.string().max(512).nullable(),
  sourceStatus: z.enum(['AVAILABLE', 'UNAVAILABLE']),
  issues: z.array(DiscoveryIssueCodeSchema).optional(),
});
export type PublicReviewsPage = z.infer<typeof PublicReviewsPageSchema>;

export const SelectionRequestSchema = z.strictObject({
  movieId: z.string().regex(SAFE_ID_RE),
  cinemaId: z.string().regex(SAFE_ID_RE),
  showtimeId: z.string().regex(SAFE_ID_RE),
  expectedCatalogVersion: z.number().int().positive().optional(),
  seenOfferRevision: z.number().int().positive().optional(),
  expectedBasePriceVnd: z.number().int().nonnegative().optional(),
});
export type SelectionRequest = z.infer<typeof SelectionRequestSchema>;

export const SelectionStatusSchema = z.enum([
  'VERIFIED_READY',
  'SHOWTIME_STOPPED',
  'SHOWTIME_NOT_FOUND',
  'MOVIE_UNPUBLISHED',
  'PRICE_CHANGED',
  'SOURCE_UNAVAILABLE',
  'BOOKING_PREREQUISITE_REQUIRED',
]);
export type SelectionStatus = z.infer<typeof SelectionStatusSchema>;

export const SelectionResultSchema = z.strictObject({
  eligibleForBooking: z.boolean(),
  status: SelectionStatusSchema,
  handoffBoundary: z.literal('BEFORE_SEAT_HOLD'),
  checkedAt: z.string().datetime({ offset: true }).optional(),
  offerChanged: z.boolean().optional(),
  offerRevision: z.number().int().positive().optional(),
  movie: z
    .object({
      movieId: z.string().regex(SAFE_ID_RE),
      slug: z.string().min(1),
      title: z.string().min(1),
      ageRating: z.string().min(1),
      catalogVersion: z.number().int().positive(),
      releaseStatus: z.string().min(1),
    })
    .optional(),
  cinema: z
    .object({
      cinemaId: z.string().regex(SAFE_ID_RE),
      slug: z.string().min(1),
      name: z.string().min(1),
      city: z.string().min(1),
      timezone: z.string().min(1),
    })
    .optional(),
  showtime: z
    .object({
      showtimeId: z.string().regex(SAFE_ID_RE),
      auditoriumId: z.string().regex(SAFE_ID_RE),
      auditoriumName: z.string().min(1),
      startTime: z.string().datetime({ offset: true }),
      localDate: z.string().regex(DATE_RE),
      localTime: z.string().regex(TIME_RE),
      format: z.string().min(1),
      basePriceVnd: z.number().int().nonnegative().nullable(),
      priceConfirmed: z.boolean().optional(),
      currency: z.literal('VND'),
      availableSeatsCount: z.number().int().nonnegative().nullable(),
      salesState: ShowtimeSalesStateSchema,
      bookingCutoffAt: z.string().datetime({ offset: true }),
    })
    .optional(),
  nextStep: z
    .object({
      b01SeatMapAvailable: z.boolean(),
      seatRoute: z.string().min(1).max(256),
      missingDependencies: z.array(z.string().min(1)).optional(),
      message: z.string().min(1).max(500),
    })
    .optional(),
  issues: z.array(z.string().min(1)).optional(),
});
export type SelectionResult = z.infer<typeof SelectionResultSchema>;

export const PersonalizationStateSchema = z.object({
  scopeType: PersonalizationScopeTypeSchema,
  scopeMarker: z.string().min(1).max(128),
  stateRevision: z.number().int().nonnegative(),
  resetEpoch: z.number().int().positive().optional(),
  mode: z.enum(['ON', 'OFF']),
  status: z.enum([
    'ACTIVE',
    'OFF',
    'EXPIRED',
    'RESET',
    'PENDING_CLOSURE',
    'UNCONFIRMED',
  ]),
  accountStatus: z
    .enum([
      'ACTIVE',
      'PENDING_CLOSURE',
      'LOCKED',
      'DELETED',
      'UNVERIFIED',
      'UNCONFIRMED',
    ])
    .optional(),
  guestLease: z
    .object({
      active: z.boolean(),
      firstEnabledAt: z.string().datetime({ offset: true }).nullable(),
      idleExpiresAt: z.string().datetime({ offset: true }).nullable(),
      absoluteExpiresAt: z.string().datetime({ offset: true }).nullable(),
    })
    .nullable()
    .optional(),
  learnedSummary: z.object({
    preferredGenres: z.array(z.string().min(1).max(64)),
    preferredCinemas: z.array(z.string().regex(SAFE_ID_RE)),
    preferredFormats: z.array(z.string().min(1).max(32)),
    signalCount: z.number().int().nonnegative(),
    retentionDays: z.number().int().positive().optional(),
  }),
  issues: z.array(DiscoveryIssueCodeSchema),
});
export type PersonalizationState = z.infer<typeof PersonalizationStateSchema>;

export const PersonalizationStateUpdateRequestSchema = z.strictObject({
  mode: z.enum(['ON', 'OFF']),
  expectedRevision: z.number().int().nonnegative().optional(),
  operationId: z.string().regex(SAFE_ID_RE).optional(),
});
export type PersonalizationStateUpdateRequest = z.infer<
  typeof PersonalizationStateUpdateRequestSchema
>;

export const PersonalizationResetRequestSchema = z.strictObject({
  expectedRevision: z.number().int().nonnegative().optional(),
  operationId: z.string().regex(SAFE_ID_RE).optional(),
});
export type PersonalizationResetRequest = z.infer<
  typeof PersonalizationResetRequestSchema
>;

export const DiscoverySignalRequestSchema = z.strictObject({
  snapshot: z.strictObject({
    scopeMarker: z.string().min(1).max(128),
    stateRevision: z.number().int().positive(),
    resetEpoch: z.number().int().positive().optional(),
  }),
  signalType: z.enum([
    'SEARCH_QUERY_MINIMIZED',
    'MOVIE_VIEW',
    'CINEMA_VIEW',
    'SHOWTIME_SELECT',
    'FORMAT_SELECT',
    'DECLARED_PREFERENCE',
  ]),
  movieId: z.string().regex(SAFE_ID_RE).optional(),
  cinemaId: z.string().regex(SAFE_ID_RE).optional(),
  genre: z.string().trim().min(1).max(64).optional(),
  format: z.string().trim().min(1).max(32).optional(),
  minimizedTopic: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .refine((v) => !PII_LIKE_RE.test(v), 'minimizedTopic must not contain PII or URLs')
    .optional(),
  clientTimestamp: z.string().datetime({ offset: true }).optional(),
});
export type DiscoverySignalRequest = z.infer<typeof DiscoverySignalRequestSchema>;

export const CatalogPublicationEventSchema = z.strictObject({
  eventId: z.string().regex(SAFE_ID_RE),
  eventType: z.enum(['MOVIE_PUBLICATION_UPSERT', 'MOVIE_PUBLICATION_TOMBSTONE']),
  movieId: z.string().regex(SAFE_ID_RE),
  catalogVersion: z.number().int().positive(),
  contentHash: z.string().min(1).max(128),
  targetGeneration: z.number().int().positive(),
  modelName: z.string().min(1).max(128),
  preprocessVersion: z.string().min(1).max(64),
  vectorSpace: z.string().min(1).max(64),
  isTombstone: z.boolean(),
  occurredAt: z.string().datetime({ offset: true }),
});
export type CatalogPublicationEvent = z.infer<typeof CatalogPublicationEventSchema>;

export const AccountLifecycleEventSchema = z.strictObject({
  eventId: z.string().regex(SAFE_ID_RE),
  eventType: z.enum([
    'ACCOUNT_DELETION_REQUESTED',
    'ACCOUNT_DELETED',
    'ACCOUNT_DELETION_CANCELLED',
    'ACCOUNT_DISABLED',
    'ACCOUNT_LOCKED',
  ]),
  accountId: z.string().regex(SAFE_ID_RE),
  fenceEpoch: z.number().int().nonnegative(),
  occurredAt: z.string().datetime({ offset: true }),
  evidenceDigest: z.string().min(1).max(128),
});
export type AccountLifecycleEvent = z.infer<typeof AccountLifecycleEventSchema>;

export const DiagnosticIssueCodeSchema = z.enum([
  'NONE',
  'VALIDATION_ERROR',
  'RATE_LIMITED',
  'SELECTION_REJECTED',
  DiscoveryIssueCode.CATALOG_DEGRADED,
  DiscoveryIssueCode.CATALOG_UNAVAILABLE,
  DiscoveryIssueCode.CORE_DEGRADED,
  DiscoveryIssueCode.SCHEDULE_UNAVAILABLE,
  DiscoveryIssueCode.COMMUNITY_DEGRADED,
  DiscoveryIssueCode.REVIEWS_UNAVAILABLE,
  DiscoveryIssueCode.SEARCH_INDEX_DEGRADED,
  DiscoveryIssueCode.INDEX_UNAVAILABLE,
  DiscoveryIssueCode.SEMANTIC_UNAVAILABLE,
  DiscoveryIssueCode.SEMANTIC_GATE_PENDING,
  DiscoveryIssueCode.IDENTITY_UNCONFIRMED,
  DiscoveryIssueCode.PERSONALIZATION_EXPIRED,
  DiscoveryIssueCode.PERSONALIZATION_UNAVAILABLE,
  DiscoveryIssueCode.PERSONALIZATION_UNCONFIRMED,
  DiscoveryIssueCode.PRICE_UNCONFIRMED,
  DiscoveryIssueCode.RESULT_INCOMPLETE,
]);

/**
 * NFR-PRIV-01 §9.6.2 strictly allowlisted telemetry payload.
 * Never permits rawQuery, URLs, headers, cookies, userId, emails, IPs, or free-form text.
 */
export const DiagnosticEventSchema = z.strictObject({
  eventId: z.string().regex(SAFE_ID_RE),
  correlationId: z.string().regex(SAFE_ID_RE).optional(),
  routeTemplate: z
    .string()
    .min(1)
    .max(160)
    .refine((v) => !v.includes('?'), 'routeTemplate must not contain query strings')
    .optional(),
  service: z.enum(['customer-web', 'catalog-service', 'cinema-core', 'community-service']),
  occurredAt: z.string().datetime({ offset: true }),
  retentionExpiresAt: z.string().datetime({ offset: true }),
  scopeType: PersonalizationScopeTypeSchema,
  executionMode: z.enum([
    DiscoveryExecutionMode.BROWSE,
    DiscoveryExecutionMode.HYBRID,
    DiscoveryExecutionMode.LEXICAL,
    DiscoveryExecutionMode.SOURCE_FALLBACK,
    'SELECTION_CHECK',
    'INDEX_WRITE',
    'PERSONALIZATION_CONTROL',
  ]),
  completeness: DiscoveryCompletenessSchema,
  outcome: z.enum(['SUCCESS', 'PARTIAL', 'FAILED', 'RATE_LIMITED', 'REJECTED']),
  issueCode: DiagnosticIssueCodeSchema,
  httpStatus: z.number().int().min(100).max(599),
  durationMs: z.number().nonnegative(),
  resultCount: z.number().int().nonnegative(),
  pageIndex: z.number().int().nonnegative().optional(),
  cursorReset: z.boolean().optional(),
  generation: z.number().int().positive().optional(),
  catalogVersion: z.number().int().positive().optional(),
  numUpdated: z.number().int().nonnegative().optional(),
  modelName: z.string().min(1).max(128).optional(),
  preprocessVersion: z.string().min(1).max(64).optional(),
  buildSha: z.string().min(1).max(64).optional(),
  environment: z.string().min(1).max(32).optional(),
});
export type DiagnosticEvent = z.infer<typeof DiagnosticEventSchema>;

export function exportDiscoveryJsonSchemas(): Record<string, Record<string, unknown>> {
  return {
    DiscoveryQuery: z.toJSONSchema(DiscoveryQuerySchema) as Record<string, unknown>,
    DiscoveryPage: z.toJSONSchema(DiscoveryPageSchema) as Record<string, unknown>,
    DiscoveryMovieDetailDto: z.toJSONSchema(
      DiscoveryMovieDetailDtoSchema,
    ) as Record<string, unknown>,
    DiscoveryCinemaSummaryDto: z.toJSONSchema(
      DiscoveryCinemaSummaryDtoSchema,
    ) as Record<string, unknown>,
    DiscoveryCinemaDetailDto: z.toJSONSchema(
      DiscoveryCinemaDetailDtoSchema,
    ) as Record<string, unknown>,
    PublicReviewDto: z.toJSONSchema(PublicReviewDtoSchema) as Record<string, unknown>,
    PublicReviewsPage: z.toJSONSchema(PublicReviewsPageSchema) as Record<string, unknown>,
    SelectionRequest: z.toJSONSchema(SelectionRequestSchema) as Record<string, unknown>,
    SelectionResult: z.toJSONSchema(SelectionResultSchema) as Record<string, unknown>,
    PersonalizationState: z.toJSONSchema(PersonalizationStateSchema) as Record<string, unknown>,
    PersonalizationStateUpdateRequest: z.toJSONSchema(
      PersonalizationStateUpdateRequestSchema,
    ) as Record<string, unknown>,
    PersonalizationResetRequest: z.toJSONSchema(
      PersonalizationResetRequestSchema,
    ) as Record<string, unknown>,
    DiscoverySignalRequest: z.toJSONSchema(DiscoverySignalRequestSchema) as Record<string, unknown>,
    CatalogPublicationEvent: z.toJSONSchema(
      CatalogPublicationEventSchema,
    ) as Record<string, unknown>,
    AccountLifecycleEvent: z.toJSONSchema(AccountLifecycleEventSchema) as Record<string, unknown>,
    DiagnosticEvent: z.toJSONSchema(DiagnosticEventSchema) as Record<string, unknown>,
  };
}
