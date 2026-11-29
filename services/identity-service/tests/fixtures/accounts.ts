import type { AccountStatus } from '@platform/contracts';

export interface SeedAccountFixture {
  key: string;
  userId: string;
  email: string;
  displayName: string;
  emailVerified: boolean;
  status?: AccountStatus;
  phoneNumber?: string | null;
  assignCustomerRole?: boolean;
  profileId: string;
  testSecretInput: string | null;
  rawPasswordHashOverride?: string;
  passwordCompromisedAt?: Date | null;
}

/**
 * Deterministic synthetic test fixtures only (UUIDv7 IDs + `.test.cinora.local` domains).
 * Never run against non-test databases and never contain real user credentials.
 */
export const TEST_ACCOUNT_FIXTURES: ReadonlyArray<SeedAccountFixture> = [
  {
    key: 'activeVerified',
    userId: '01955000-0000-7000-8000-000000000001',
    email: 'verified.customer@test.cinora.local',
    displayName: 'Minh Anh Khách Hàng',
    emailVerified: true,
    status: 'ACTIVE',
    phoneNumber: '+84912345678',
    profileId: 'pwd2-nfc-argon2id-v1',
    testSecretInput: 'correct horse battery staple',
  },
  {
    key: 'activeUnverified',
    userId: '01955000-0000-7000-8000-000000000002',
    email: 'unverified.customer@test.cinora.local',
    displayName: 'Chưa Xác Minh Email',
    emailVerified: false,
    status: 'ACTIVE',
    phoneNumber: '+84987654321',
    profileId: 'pwd2-nfc-argon2id-v1',
    testSecretInput: 'unverified valid passphrase 99',
  },
  {
    key: 'pendingClosure',
    userId: '01955000-0000-7000-8000-000000000003',
    email: 'pending.closure@test.cinora.local',
    displayName: 'Tài Khoản Chờ Đóng',
    emailVerified: true,
    status: 'PENDING_CLOSURE',
    phoneNumber: '+84934567890',
    profileId: 'pwd2-nfc-argon2id-v1',
    testSecretInput: 'pending closure passphrase 2026',
  },
  {
    key: 'lockedAccount',
    userId: '01955000-0000-7000-8000-000000000004',
    email: 'locked.customer@test.cinora.local',
    displayName: 'Tài Khoản Bị Khóa',
    emailVerified: true,
    status: 'LOCKED',
    phoneNumber: '+84945678901',
    profileId: 'pwd2-nfc-argon2id-v1',
    testSecretInput: 'locked account passphrase 2026',
  },
  {
    key: 'deletedAccount',
    userId: '01955000-0000-7000-8000-000000000005',
    email: 'deleted.customer@test.cinora.local',
    displayName: 'Tài Khoản Đã Xóa',
    emailVerified: true,
    status: 'DELETED',
    profileId: 'pwd2-nfc-argon2id-v1',
    testSecretInput: 'deleted account passphrase 2026',
  },
  {
    key: 'compromisedActive',
    userId: '01955000-0000-7000-8000-000000000006',
    email: 'compromised.customer@test.cinora.local',
    displayName: 'Tài Khoản Lộ Mật Khẩu',
    emailVerified: true,
    status: 'ACTIVE',
    phoneNumber: '+84967890123',
    profileId: 'pwd2-nfc-argon2id-v1',
    testSecretInput: 'compromised secret phrase 2026',
    passwordCompromisedAt: new Date('2026-11-15T10:00:00.000Z'),
  },
  {
    key: 'legacyWeakValid',
    userId: '01955000-0000-7000-8000-000000000007',
    email: 'legacy.customer@test.cinora.local',
    displayName: 'Khách Legacy V1',
    emailVerified: true,
    status: 'ACTIVE',
    profileId: 'legacy-v1-scrypt-nfkc',
    // Full-width "Ａ" verifies NFKC equivalence under legacy v1 profile despite < 15 chars
    testSecretInput: 'Cinema99\uFF21',
  },
  {
    key: 'registered007Compatible',
    userId: '01955000-0000-7000-8000-000000000008',
    email: 'registered.007@test.cinora.local',
    displayName: 'Khách Đăng Ký 007',
    emailVerified: true,
    // Omit status during insert to test PostgreSQL DEFAULT 'ACTIVE' compatibility with 007
    phoneNumber: '+84901234567',
    assignCustomerRole: true,
    profileId: 'reg-007-argon2id-phc-v1',
    // Precomposed NFC Vietnamese characters; verifies NFD input login too
    testSecretInput: 'm\u1EADt kh\u1EA9u r\u1EA5t d\u00E0i v\u00E0 an to\u00E0n',
  },
  {
    key: 'unknownLegacyFormat',
    userId: '01955000-0000-7000-8000-000000000009',
    email: 'unknown.format@test.cinora.local',
    displayName: 'Định Dạng Không Xác Định',
    emailVerified: true,
    status: 'ACTIVE',
    profileId: 'unknown-unrecognized-profile',
    testSecretInput: null,
    rawPasswordHashOverride: 'unknown-unrecognized-v9$deadbeef$cafebabe',
  },
];
