from __future__ import annotations

import json
import subprocess
from pathlib import Path

import pytest
from pydantic import ValidationError

from generated.profile_password_models import SCHEMA_MODELS

PYTHON_ROOT = Path(__file__).resolve().parent.parent
CONTRACTS_ROOT = PYTHON_ROOT.parent
JSON_SCHEMA_DIR = CONTRACTS_ROOT / "generated" / "jsonschema"
GENERATED_DIR = PYTHON_ROOT / "generated"
PROFILE_TS_URL = (CONTRACTS_ROOT / "src" / "auth" / "profile.ts").as_uri()

UUID_1 = "11111111-1111-4111-8111-111111111111"
UUID_2 = "22222222-2222-4222-8222-222222222222"
UUID_3 = "33333333-3333-4333-8333-333333333333"

PARITY_FIXTURES: list[tuple[str, str, object, bool]] = [
    (
        "ApiSignInResponse",
        "valid_snapshot",
        {
            "success": True,
            "timestamp": "2026-12-01T10:00:00.000Z",
            "data": {
                "user": {
                    "id": UUID_1,
                    "email": "lan@example.com",
                    "name": "Lan",
                    "emailVerified": True,
                    "accountStatus": "ACTIVE",
                },
                "session": {
                    "id": UUID_2,
                    "mode": "STANDARD",
                    "expiresAt": "2026-12-01T12:00:00.000Z",
                    "absoluteExpiresAt": "2026-12-02T12:00:00.000Z",
                },
            },
        },
        True,
    ),
    (
        "ApiSignInResponse",
        "valid_mfa_challenge",
        {
            "success": True,
            "timestamp": "2026-12-01T10:00:00.000Z",
            "data": {
                "status": "MFA_REQUIRED",
                "challengeId": UUID_3,
                "challengeExpiresAt": "2026-12-01T10:05:00.000Z",
                "recoveryTtlSeconds": 90,
                "allowedMethods": ["TOTP", "BACKUP_CODE"],
            },
        },
        True,
    ),
    (
        "ApiSignInResponse",
        "reject_extra_field",
        {
            "success": True,
            "timestamp": "2026-12-01T10:00:00.000Z",
            "extraLeak": "forbidden",
            "data": {
                "status": "MFA_REQUIRED",
                "challengeId": UUID_3,
                "challengeExpiresAt": "2026-12-01T10:05:00.000Z",
                "recoveryTtlSeconds": 90,
                "allowedMethods": ["TOTP"],
            },
        },
        False,
    ),
    (
        "ApiSignInResponse",
        "reject_wrong_recovery_ttl",
        {
            "success": True,
            "timestamp": "2026-12-01T10:00:00.000Z",
            "data": {
                "status": "MFA_REQUIRED",
                "challengeId": UUID_3,
                "challengeExpiresAt": "2026-12-01T10:05:00.000Z",
                "recoveryTtlSeconds": 120,
                "allowedMethods": ["TOTP"],
            },
        },
        False,
    ),
    (
        "VerifyMfaRequest",
        "valid_verify",
        {
            "action": "VERIFY",
            "challengeId": UUID_1,
            "method": "TOTP",
            "code": "123456",
        },
        True,
    ),
    (
        "VerifyMfaRequest",
        "valid_recover_session",
        {
            "action": "RECOVER_SESSION",
            "challengeId": UUID_1,
        },
        True,
    ),
    (
        "VerifyMfaRequest",
        "reject_recover_with_code_field",
        {
            "action": "RECOVER_SESSION",
            "challengeId": UUID_1,
            "code": "123456",
        },
        False,
    ),
    (
        "UpdateCustomerProfileRequest",
        "valid_explicit_nulls_optional_omitted",
        {
            "name": "Lan Nguyễn",
            "phoneNumber": None,
            "dateOfBirth": None,
            "gender": None,
            "expectedVersion": 1,
        },
        True,
    ),
    (
        "UpdateCustomerProfileRequest",
        "valid_populated_optional_current_password",
        {
            "name": "Lan Nguyễn",
            "phoneNumber": "0912345678",
            "dateOfBirth": "1999-05-01",
            "gender": "FEMALE",
            "expectedVersion": 3,
            "currentPassword": "my-current-password-123",
        },
        True,
    ),
    (
        "UpdateCustomerProfileRequest",
        "reject_zero_version_and_empty_name",
        {
            "name": "",
            "phoneNumber": None,
            "dateOfBirth": None,
            "gender": None,
            "expectedVersion": 0,
        },
        False,
    ),
    (
        "UpdateCustomerProfileRequest",
        "reject_non_iso_dob",
        {
            "name": "Lan",
            "phoneNumber": None,
            "dateOfBirth": "01/05/1999",
            "gender": None,
            "expectedVersion": 1,
        },
        False,
    ),
    (
        "CustomerProfileView",
        "valid_with_nullables",
        {
            "userId": UUID_1,
            "name": "Lan",
            "email": "lan@example.com",
            "emailVerified": True,
            "phoneNumber": None,
            "dateOfBirth": None,
            "gender": None,
            "accountStatus": "ACTIVE",
            "passwordUpdatedAt": None,
            "passwordCompromised": False,
            "version": 1,
            "emailChangeRevision": 0,
            "observedAt": "2026-12-01T10:00:00.000Z",
            "session": {
                "id": UUID_2,
                "mode": "STANDARD",
                "expiresAt": "2026-12-01T12:00:00.000Z",
                "absoluteExpiresAt": "2026-12-02T12:00:00.000Z",
            },
            "pendingEmailChange": None,
        },
        True,
    ),
    (
        "CustomerProfileView",
        "reject_naive_observed_at",
        {
            "userId": UUID_1,
            "name": "Lan",
            "email": "lan@example.com",
            "emailVerified": True,
            "phoneNumber": None,
            "dateOfBirth": None,
            "gender": None,
            "accountStatus": "ACTIVE",
            "passwordUpdatedAt": None,
            "passwordCompromised": False,
            "version": 1,
            "emailChangeRevision": 0,
            "observedAt": "2026-12-01T10:00:00",
            "session": {
                "id": UUID_2,
                "mode": "STANDARD",
                "expiresAt": "2026-12-01T12:00:00.000Z",
                "absoluteExpiresAt": "2026-12-02T12:00:00.000Z",
            },
            "pendingEmailChange": None,
        },
        False,
    ),
    (
        "ChangeCustomerPasswordRequest",
        "reject_over_16384_chars",
        {
            "currentPassword": "a" * 16385,
            "newPassword": "new-password-15-chars",
            "confirmPassword": "new-password-15-chars",
        },
        False,
    ),
    (
        "InternalClaimCheckConsumeRequest",
        "valid_v1",
        {"claimId": UUID_1, "attemptNumber": 1},
        True,
    ),
    (
        "InternalClaimCheckConsumeRequest",
        "valid_v2_take_over",
        {
            "claimId": UUID_1,
            "attemptNumber": 2,
            "action": "TAKE_OVER",
            "workerId": "worker-1",
            "acquisitionId": UUID_2,
        },
        True,
    ),
    (
        "InternalClaimCheckConsumeRequest",
        "reject_mixed_v2_fields_without_action_fields",
        {
            "claimId": UUID_1,
            "attemptNumber": 2,
            "action": "REPLAY_LEASE",
            "workerId": "worker-1",
            "acquisitionId": UUID_2,
        },
        False,
    ),
    (
        "InternalClaimCheckV2ErrorResponse",
        "valid_turn_dispatch_started_k_lt_5",
        {
            "success": False,
            "code": "TURN_DISPATCH_ALREADY_STARTED",
            "message": "Turn already dispatched",
            "attemptNumber": 4,
            "nextAttemptNumber": 5,
            "retryEligibleAt": "2026-12-01T10:04:00.000Z",
        },
        True,
    ),
    (
        "InternalClaimCheckV2ErrorResponse",
        "valid_turn_dispatch_cap_k5",
        {
            "success": False,
            "code": "TURN_DISPATCH_CAP_REACHED_UNCONFIRMED",
            "message": "Max 5 attempts reached",
            "attemptNumber": 5,
            "reconciliationOnly": True,
            "nextAttemptNumber": None,
        },
        True,
    ),
    (
        "InternalClaimCheckV2ErrorResponse",
        "reject_turn6_on_already_started",
        {
            "success": False,
            "code": "TURN_DISPATCH_ALREADY_STARTED",
            "message": "Invalid turn 6",
            "attemptNumber": 5,
            "nextAttemptNumber": 6,
            "retryEligibleAt": "2026-12-01T10:05:00.000Z",
        },
        False,
    ),
    (
        "InternalClaimCheckTurnOutcomeRequest",
        "valid_unknown_outcome_initiated_true",
        {
            "claimId": UUID_1,
            "attemptNumber": 1,
            "workerId": "worker-1",
            "leaseEpoch": 1,
            "leaseToken": UUID_2,
            "providerCallInitiated": True,
            "outcome": "UNKNOWN_OUTCOME",
            "outcomeCode": "PROVIDER_TIMEOUT",
        },
        True,
    ),
    (
        "IdentityRevocationKafkaEvent",
        "valid_heartbeat",
        {
            "eventId": UUID_1,
            "eventType": "REVOCATION_STREAM_HEARTBEAT",
            "eventVersion": "v1",
            "data": {
                "heartbeatId": UUID_2,
                "sourceEmittedAt": "2026-12-01T10:00:05.000Z",
                "latestRevocationSeq": 10,
                "earliestRetainedSeq": 1,
            },
        },
        True,
    ),
    (
        "RevocationHistoryPrunedError",
        "valid_410_pruned",
        {
            "success": False,
            "code": "REVOCATION_HISTORY_PRUNED",
            "requestedAfterSeq": 2,
            "earliestRetainedSeq": 5,
            "reseedRequired": True,
            "message": "Reseed required",
        },
        True,
    ),
]


def _run_zod_batch(cases: list[tuple[str, str, object]]) -> list[bool]:
    script = f"""
import * as contracts from {json.dumps(PROFILE_TS_URL)};

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const items = JSON.parse(Buffer.concat(chunks).toString('utf8'));
const results = items.map(([schemaName, payload]) => {{
  const schema = contracts[`${{schemaName}}Schema`];
  if (!schema) throw new Error(`Missing schema ${{schemaName}}Schema`);
  return schema.safeParse(payload).success;
}});
process.stdout.write(JSON.stringify(results));
"""
    proc = subprocess.run(
        ["node", "--input-type=module", "-e", script],
        input=json.dumps([[s, p] for s, _, p in cases]),
        text=True,
        capture_output=True,
        check=True,
    )
    return json.loads(proc.stdout)


def test_all_42_schemas_exported_and_in_sync_with_codegen(tmp_path: Path) -> None:
    schema_files = sorted(p.stem for p in JSON_SCHEMA_DIR.glob("*.json"))
    assert len(schema_files) == 42
    assert sorted(SCHEMA_MODELS.keys()) == schema_files

    regen_dir = tmp_path / "regen"
    subprocess.run(
        [
            "uv",
            "run",
            "datamodel-codegen",
            "--input",
            str(JSON_SCHEMA_DIR),
            "--input-file-type",
            "jsonschema",
            "--output-model-type",
            "pydantic_v2.BaseModel",
            "--keep-model-order",
            "--use-annotated",
            "--use-standard-collections",
            "--target-python-version",
            "3.13",
            "--disable-timestamp",
            "--output",
            str(regen_dir),
        ],
        cwd=PYTHON_ROOT,
        check=True,
    )
    for stem in schema_files:
        expected_code = (GENERATED_DIR / f"{stem}.py").read_text(encoding="utf-8")
        actual_code = (regen_dir / f"{stem}.py").read_text(encoding="utf-8")
        assert expected_code == actual_code, f"Generated Pydantic model drift in {stem}.py"


def test_zod4_and_pydantic_v2_cross_language_parity() -> None:
    zod_outcomes = _run_zod_batch([(schema_name, case_name, payload) for schema_name, case_name, payload, _ in PARITY_FIXTURES])
    assert len(zod_outcomes) == len(PARITY_FIXTURES)

    for (schema_name, case_name, payload, expected_ok), zod_ok in zip(PARITY_FIXTURES, zod_outcomes, strict=True):
        model_cls = SCHEMA_MODELS[schema_name]
        try:
            model_cls.model_validate(payload)
            pydantic_ok = True
        except ValidationError:
            pydantic_ok = False

        assert zod_ok is expected_ok, f"Zod expectation mismatch for {schema_name}.{case_name}"
        assert pydantic_ok is expected_ok, f"Pydantic expectation mismatch for {schema_name}.{case_name}"
        assert pydantic_ok == zod_ok, f"Zod/Pydantic parity mismatch for {schema_name}.{case_name}"


def test_agent_service_zero_profile_tools_br34() -> None:
    agent_dir = (CONTRACTS_ROOT.parent.parent / "services" / "agent-service").resolve()
    forbidden_name_tokens = ("profile", "email_change", "change_password", "verify_mfa", "two_factor")
    forbidden_src_symbols = (
        "profile_password_models",
        "CustomerProfile",
        "UpdateProfile",
        "ChangeCustomerPassword",
        "EmailChange",
        "VerifyMfa",
        "/api/profile",
        "/change-password",
        "/verify-mfa",
    )
    ignored_dirs = {".venv", "__pycache__", ".pytest_cache"}

    for path in agent_dir.rglob("*"):
        if any(part in ignored_dirs for part in path.relative_to(agent_dir).parts) or not path.is_file():
            continue
        lower_name = path.name.lower()
        assert not any(token in lower_name for token in forbidden_name_tokens), (
            f"BR-34 violation: forbidden A-04 file in agent-service: {path.relative_to(agent_dir)}"
        )

    src_dir = agent_dir / "src"
    if src_dir.exists():
        for py_file in src_dir.rglob("*.py"):
            if "__pycache__" in py_file.parts:
                continue
            content = py_file.read_text(encoding="utf-8")
            for symbol in forbidden_src_symbols:
                assert symbol not in content, (
                    f"BR-34 violation: forbidden symbol {symbol!r} in {py_file.relative_to(agent_dir)}"
                )
