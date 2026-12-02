# Generated barrel re-exporting all 42 Pydantic v2 models from Draft-07 JSON Schemas.
from __future__ import annotations

from .ApiSignInResponse import Model as ApiSignInResponse
from .CancelEmailChangeRequest import Model as CancelEmailChangeRequest
from .CancelEmailChangeResponse import Model as CancelEmailChangeResponse
from .ChangeCustomerPasswordRequest import Model as ChangeCustomerPasswordRequest
from .ChangeCustomerPasswordResponse import Model as ChangeCustomerPasswordResponse
from .CommitEmailChangeRequest import Model as CommitEmailChangeRequest
from .CommitEmailChangeResponse import Model as CommitEmailChangeResponse
from .CustomerProfileView import Model as CustomerProfileView
from .GetCurrentEmailChangeResponse import Model as GetCurrentEmailChangeResponse
from .IdentityRevocationKafkaEvent import Model as IdentityRevocationKafkaEvent
from .IdentityRevocationStreamEvent import Model as IdentityRevocationStreamEvent
from .IdentitySignInResponse import Model as IdentitySignInResponse
from .InitiateEmailChangeRequest import Model as InitiateEmailChangeRequest
from .InitiateEmailChangeResponse import Model as InitiateEmailChangeResponse
from .InternalClaimCheckAuthorizeSendRequest import Model as InternalClaimCheckAuthorizeSendRequest
from .InternalClaimCheckAuthorizeSendResponse import Model as InternalClaimCheckAuthorizeSendResponse
from .InternalClaimCheckConsumeRequest import Model as InternalClaimCheckConsumeRequest
from .InternalClaimCheckConsumeResponse import Model as InternalClaimCheckConsumeResponse
from .InternalClaimCheckReleaseRequest import Model as InternalClaimCheckReleaseRequest
from .InternalClaimCheckReleaseResponse import Model as InternalClaimCheckReleaseResponse
from .InternalClaimCheckTurnOutcomeError import Model as InternalClaimCheckTurnOutcomeError
from .InternalClaimCheckTurnOutcomeRequest import Model as InternalClaimCheckTurnOutcomeRequest
from .InternalClaimCheckTurnOutcomeResponse import Model as InternalClaimCheckTurnOutcomeResponse
from .InternalClaimCheckV2ErrorResponse import Model as InternalClaimCheckV2ErrorResponse
from .InternalRevocationAckError import Model as InternalRevocationAckError
from .InternalRevocationAckRequest import Model as InternalRevocationAckRequest
from .InternalRevocationAckResponse import Model as InternalRevocationAckResponse
from .InternalRevocationBatchResponse import Model as InternalRevocationBatchResponse
from .InternalRevocationWatermarkResponse import Model as InternalRevocationWatermarkResponse
from .OutboxNotificationClaimCheckEvent import Model as OutboxNotificationClaimCheckEvent
from .PendingEmailChangeView import Model as PendingEmailChangeView
from .ProfileConflictErrorResponse import Model as ProfileConflictErrorResponse
from .ProfileErrorCode import Model as ProfileErrorCode
from .ProfileErrorResponse import Model as ProfileErrorResponse
from .RevocationHistoryPrunedError import Model as RevocationHistoryPrunedError
from .RevocationStreamHeartbeatEvent import Model as RevocationStreamHeartbeatEvent
from .SignInMfaChallengeResponse import Model as SignInMfaChallengeResponse
from .UpdateCustomerProfileRequest import Model as UpdateCustomerProfileRequest
from .UpdateCustomerProfileResponse import Model as UpdateCustomerProfileResponse
from .VerifyEmailChangeOtpRequest import Model as VerifyEmailChangeOtpRequest
from .VerifyEmailChangeOtpResponse import Model as VerifyEmailChangeOtpResponse
from .VerifyMfaRequest import Model as VerifyMfaRequest

SCHEMA_MODELS: dict[str, type] = {
    "ApiSignInResponse": ApiSignInResponse,
    "CancelEmailChangeRequest": CancelEmailChangeRequest,
    "CancelEmailChangeResponse": CancelEmailChangeResponse,
    "ChangeCustomerPasswordRequest": ChangeCustomerPasswordRequest,
    "ChangeCustomerPasswordResponse": ChangeCustomerPasswordResponse,
    "CommitEmailChangeRequest": CommitEmailChangeRequest,
    "CommitEmailChangeResponse": CommitEmailChangeResponse,
    "CustomerProfileView": CustomerProfileView,
    "GetCurrentEmailChangeResponse": GetCurrentEmailChangeResponse,
    "IdentityRevocationKafkaEvent": IdentityRevocationKafkaEvent,
    "IdentityRevocationStreamEvent": IdentityRevocationStreamEvent,
    "IdentitySignInResponse": IdentitySignInResponse,
    "InitiateEmailChangeRequest": InitiateEmailChangeRequest,
    "InitiateEmailChangeResponse": InitiateEmailChangeResponse,
    "InternalClaimCheckAuthorizeSendRequest": InternalClaimCheckAuthorizeSendRequest,
    "InternalClaimCheckAuthorizeSendResponse": InternalClaimCheckAuthorizeSendResponse,
    "InternalClaimCheckConsumeRequest": InternalClaimCheckConsumeRequest,
    "InternalClaimCheckConsumeResponse": InternalClaimCheckConsumeResponse,
    "InternalClaimCheckReleaseRequest": InternalClaimCheckReleaseRequest,
    "InternalClaimCheckReleaseResponse": InternalClaimCheckReleaseResponse,
    "InternalClaimCheckTurnOutcomeError": InternalClaimCheckTurnOutcomeError,
    "InternalClaimCheckTurnOutcomeRequest": InternalClaimCheckTurnOutcomeRequest,
    "InternalClaimCheckTurnOutcomeResponse": InternalClaimCheckTurnOutcomeResponse,
    "InternalClaimCheckV2ErrorResponse": InternalClaimCheckV2ErrorResponse,
    "InternalRevocationAckError": InternalRevocationAckError,
    "InternalRevocationAckRequest": InternalRevocationAckRequest,
    "InternalRevocationAckResponse": InternalRevocationAckResponse,
    "InternalRevocationBatchResponse": InternalRevocationBatchResponse,
    "InternalRevocationWatermarkResponse": InternalRevocationWatermarkResponse,
    "OutboxNotificationClaimCheckEvent": OutboxNotificationClaimCheckEvent,
    "PendingEmailChangeView": PendingEmailChangeView,
    "ProfileConflictErrorResponse": ProfileConflictErrorResponse,
    "ProfileErrorCode": ProfileErrorCode,
    "ProfileErrorResponse": ProfileErrorResponse,
    "RevocationHistoryPrunedError": RevocationHistoryPrunedError,
    "RevocationStreamHeartbeatEvent": RevocationStreamHeartbeatEvent,
    "SignInMfaChallengeResponse": SignInMfaChallengeResponse,
    "UpdateCustomerProfileRequest": UpdateCustomerProfileRequest,
    "UpdateCustomerProfileResponse": UpdateCustomerProfileResponse,
    "VerifyEmailChangeOtpRequest": VerifyEmailChangeOtpRequest,
    "VerifyEmailChangeOtpResponse": VerifyEmailChangeOtpResponse,
    "VerifyMfaRequest": VerifyMfaRequest,
}

__all__ = [
    "SCHEMA_MODELS",
    "ApiSignInResponse",
    "CancelEmailChangeRequest",
    "CancelEmailChangeResponse",
    "ChangeCustomerPasswordRequest",
    "ChangeCustomerPasswordResponse",
    "CommitEmailChangeRequest",
    "CommitEmailChangeResponse",
    "CustomerProfileView",
    "GetCurrentEmailChangeResponse",
    "IdentityRevocationKafkaEvent",
    "IdentityRevocationStreamEvent",
    "IdentitySignInResponse",
    "InitiateEmailChangeRequest",
    "InitiateEmailChangeResponse",
    "InternalClaimCheckAuthorizeSendRequest",
    "InternalClaimCheckAuthorizeSendResponse",
    "InternalClaimCheckConsumeRequest",
    "InternalClaimCheckConsumeResponse",
    "InternalClaimCheckReleaseRequest",
    "InternalClaimCheckReleaseResponse",
    "InternalClaimCheckTurnOutcomeError",
    "InternalClaimCheckTurnOutcomeRequest",
    "InternalClaimCheckTurnOutcomeResponse",
    "InternalClaimCheckV2ErrorResponse",
    "InternalRevocationAckError",
    "InternalRevocationAckRequest",
    "InternalRevocationAckResponse",
    "InternalRevocationBatchResponse",
    "InternalRevocationWatermarkResponse",
    "OutboxNotificationClaimCheckEvent",
    "PendingEmailChangeView",
    "ProfileConflictErrorResponse",
    "ProfileErrorCode",
    "ProfileErrorResponse",
    "RevocationHistoryPrunedError",
    "RevocationStreamHeartbeatEvent",
    "SignInMfaChallengeResponse",
    "UpdateCustomerProfileRequest",
    "UpdateCustomerProfileResponse",
    "VerifyEmailChangeOtpRequest",
    "VerifyEmailChangeOtpResponse",
    "VerifyMfaRequest",
]
