export const cinemaCoreMigrationManifest = [
  {
    version: 1,
    id: '0001_public_showtimes.sql',
    folder: '../db/migrations/',
    checksum: '910c7355cdba9f86d787444db1b784c185089565f523af317558dcfe34550310',
    schemaFingerprint: '60dbfa47d9740d9073034fcd2b886140475c91e5257a951b58755af75722de29',
    tables: ['cinemas', 'auditoriums', 'showtimes'],
  },
  {
    version: 2,
    id: '0002_search_work.sql',
    folder: '../db/migrations/',
    checksum: '679d51274e2e7c080f63898668a1b8905d38cf1933288f5b8f624897ae188b85',
    schemaFingerprint: 'cca78f812a7268fc394be592cfcf09c89d9e04fefcc548b55e9053e7788d5131',
    tables: ['search_index_generations', 'search_index_obligations', 'search_keyword_coverage', 'search_vector_coverage'],
  },
  {
    version: 3,
    id: '0003_discovery_preferences.sql',
    folder: '../db/migrations/',
    checksum: 'aa4d16f7d9533cea96a44166e0345bb4f0bbe75a230509d3a2459edbfba29a3f',
    schemaFingerprint: 'ab37a4c065c02e175c279f4910e70ec8d2874190d6201481d269acb7f22801fb',
    tables: ['account_discovery_controls', 'account_taste_profiles', 'discovery_signals', 'personalization_cleanups'],
  },
  {
    version: 4,
    id: '0004_identity_revocations.sql',
    folder: './migrations/',
    checksum: 'deaf595b36e2a98098cb11192c1ce50e18795c8066a6a49377d436a62058cab6',
    schemaFingerprint: 'c7c0a69fa3e223e3e3b027dd11089244a03633e4fbdd0f9088fd17b9895292d6',
    tables: ['core_identity_revocations', 'core_applied_revocation_seqs', 'core_revocation_sync_state', 'core_identity_session_revocations'],
  },
] as const;

export const legacyLedgerFingerprint = '5db11b6f0d054c8ff03011b1bbcbd9a620970d9e606062ccf336aad151a30d4c';
export const versionedLedgerFingerprint = 'd763e7192c6296daa5cd56a8081ca799a3533300ae280dc2213767b29e3221c7';
