"""Cross-language Pydantic v2 schema tests matching TS Wire Schemas & JSON Schema Draft-07."""

from __future__ import annotations

import json
from pathlib import Path
import sys
import pytest
from pydantic import ValidationError

SERVICE_SRC = Path(__file__).resolve().parents[1] / "src"
REPO_ROOT = Path(__file__).resolve().parents[3]
if str(SERVICE_SRC) not in sys.path:
    sys.path.insert(0, str(SERVICE_SRC))

from schemas.password_recovery import (  # noqa: E402
    Action,
    InternalCoreAuthorizeActionRequest,
    InternalCoreAuthorizeActionResponse,
    InternalIdentityConfirmResponse,
    InternalRevocationAckRequest,
    InternalRevocationAckResponse,
    PasswordRecoveryAcceptedResponse,
    PasswordRecoveryConfirmRequest,
    PasswordRecoveryConfirmResponse,
    PasswordRecoveryRequest,
    PasswordRecoveryResendRequest,
    PasswordRecoveryVerifyOtpRequest,
    PasswordRecoveryVerifyOtpResponse,
)


def test_generated_json_schema_bundle_exists_and_matches_models() -> None:
    bundle_path = REPO_ROOT / "packages" / "contracts" / "generated" / "password-recovery.schemas.json"
    bundle = json.loads(bundle_path.read_text(encoding="utf-8"))
    defs = bundle["$defs"]
    assert set(defs.keys()) == {
        "PasswordRecoveryRequest",
        "PasswordRecoveryResendRequest",
        "PasswordRecoveryVerifyOtpRequest",
        "PasswordRecoveryConfirmRequest",
        "PasswordRecoveryAcceptedResponse",
        "PasswordRecoveryVerifyOtpResponse",
        "PasswordRecoveryConfirmResponse",
        "InternalIdentityConfirmResponse",
        "InternalCoreAuthorizeActionRequest",
        "InternalCoreAuthorizeActionResponse",
        "InternalRevocationAckRequest",
        "InternalRevocationAckResponse",
    }


def test_request_models_mirror_ts_wire_constraints() -> None:
    # Leading/trailing whitespace is preserved in Wire schema (App layer trims/validates)
    req = PasswordRecoveryRequest(email="  KhachHang@Example.COM  ")
    assert req.email == "  KhachHang@Example.COM  "

    with pytest.raises(ValidationError):
        PasswordRecoveryRequest(email="")

    with pytest.raises(ValidationError):
        PasswordRecoveryRequest(email="a" * 255)

    resend = PasswordRecoveryResendRequest(email="user.test@example.com")
    assert resend.email == "user.test@example.com"

    # Leading zeros in 6-digit OTP remain strings
    verify_ok = PasswordRecoveryVerifyOtpRequest(email="user.test@example.com", otpCode="012345")
    assert verify_ok.otp_code == "012345"

    # <= 16 non-digit wire-passes; App layer catches INVALID_OTP_FORMAT
    verify_non_digit = PasswordRecoveryVerifyOtpRequest(email="user.test@example.com", otpCode="01ab45")
    assert verify_non_digit.otp_code == "01ab45"

    with pytest.raises(ValidationError):
        PasswordRecoveryVerifyOtpRequest(email="user.test@example.com", otpCode="0" * 17)

    # NFD 256 UTF-16 units passes Wire <= 1024
    confirm_nfd = PasswordRecoveryConfirmRequest(
        resetGrantToken="valid_opaque_grant_token_sample_43chars_abc",
        newPassword="e\u0301" * 128,
        confirmPassword="\u00e9" * 128,
    )
    assert len(confirm_nfd.new_password) == 256

    with pytest.raises(ValidationError):
        PasswordRecoveryConfirmRequest(
            resetGrantToken="",
            newPassword="validPassword123",
            confirmPassword="validPassword123",
        )


def test_response_and_internal_models_validate_aliases() -> None:
    accepted = PasswordRecoveryAcceptedResponse(
        success=True,
        message="Nếu email tồn tại trong hệ thống, mã xác thực đã được gửi.",
        cooldownSeconds=60,
    )
    assert accepted.cooldown_seconds == 60

    verified = PasswordRecoveryVerifyOtpResponse(
        success=True,
        verified=True,
        resetGrantToken="opaque_token_sample_min_32_characters_long",
        grantExpiresAt="2026-11-30T12:00:00.000Z",
    )
    assert verified.verified is True

    confirm_web = PasswordRecoveryConfirmResponse(
        success=True,
        message="Mật khẩu đã được cập nhật.",
        identityPasswordUpdated=True,
        identitySessionsRevoked=True,
        coreSyncStatus="PENDING_PROPAGATION",
        nextStep="SIGN_IN_REQUIRED",
        currentClientSessionInvalidated=True,
    )
    assert confirm_web.current_client_session_invalidated is True

    confirm_internal = InternalIdentityConfirmResponse(
        success=True,
        message="Mật khẩu đã được cập nhật.",
        identityPasswordUpdated=True,
        identitySessionsRevoked=True,
        coreSyncStatus="PENDING_PROPAGATION",
        nextStep="SIGN_IN_REQUIRED",
        revokedClientSessionMatched=True,
    )
    assert confirm_internal.revoked_client_session_matched is True

    authz_req = InternalCoreAuthorizeActionRequest(
        sub="user-1",
        sid="sess-1",
        sessionEpoch=1,
        action="CREATE_HOLD",
    )
    assert authz_req.session_epoch == 1

    authz_resp = InternalCoreAuthorizeActionResponse.model_validate(
        {
            "code": "ALLOWED",
            "allowed": True,
            "action": "CREATE_HOLD",
            "sub": "user-1",
            "sid": "sess-1",
            "authorizedSessionEpoch": 1,
            "accountStatus": "ACTIVE",
            "emailVerified": True,
        }
    )
    assert authz_resp.root.code == "ALLOWED"

    ack_req = InternalRevocationAckRequest(consumerId="cinema-core-revocation-projection", ackedContiguousSeq=12)
    assert ack_req.acked_contiguous_seq == 12

    ack_resp = InternalRevocationAckResponse(
        consumerId="cinema-core-revocation-projection",
        servicePrincipal="cinema-core",
        consumerStatus="ACTIVE",
        lastAckedContiguousSeq=12,
        earliestRetainedSeq=0,
        committedLastSeq=12,
        serverTime="2026-11-30T12:00:00.000Z",
    )
    assert ack_resp.last_acked_contiguous_seq == 12


def test_core_authorize_models_support_revise_order_and_existing_actions() -> None:
    expected_actions = {"CREATE_HOLD", "CREATE_ORDER", "CREATE_PAYMENT_INTENT", "REVISE_ORDER"}
    assert {a.value for a in Action} == expected_actions

    req = InternalCoreAuthorizeActionRequest(
        sub="user-1",
        sid="sess-1",
        sessionEpoch=2,
        action="REVISE_ORDER",
    )
    assert req.action == Action.revise_order

    resp = InternalCoreAuthorizeActionResponse.model_validate(
        {
            "code": "ALLOWED",
            "allowed": True,
            "action": "REVISE_ORDER",
            "sub": "user-1",
            "sid": "sess-1",
            "authorizedSessionEpoch": 2,
            "accountStatus": "ACTIVE",
            "emailVerified": True,
        }
    )
    assert resp.root.action == Action.revise_order


def test_booking_authorize_live_validity_matches_wire_constraints():
    allowed = {
        'code': 'ALLOWED', 'allowed': True, 'action': 'CREATE_HOLD',
        'sub': 'fixture-user', 'sid': 'fixture-session', 'authorizedSessionEpoch': 1,
        'accountStatus': 'ACTIVE', 'emailVerified': True,
    }
    assert InternalCoreAuthorizeActionResponse.model_validate(allowed).root.valid_for_ms is None
    result = InternalCoreAuthorizeActionResponse.model_validate({**allowed, 'validForMs': 450})
    assert result.root.valid_for_ms == 450
    for invalid in (None, 0, 451, '450', 1.5):
        with pytest.raises(ValidationError):
            InternalCoreAuthorizeActionResponse.model_validate({**allowed, 'validForMs': invalid})
