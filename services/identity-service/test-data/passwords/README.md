# Compromised / Common Credentials Dataset — A-03 Identity Service

## Local Test Fixture (Deterministic Offline CI/Test Run)

- **File**: `common-credentials-fixture.txt`
- **SHA-256**: `FBDA106F8E2E5933714A958075A4BEC3EE7A09AC1DFD40CEBB4117D57DA55C39`
- **Scope**: Curated synthetic & well-known weak passphrases (>= 15 characters) strictly for offline unit/integration testing and seed validation without unapproved external network downloads.
- **Integrity policy**: Loading the dataset requires exact SHA-256 checksum match; missing file or checksum mismatch immediately aborts new password creation rather than falling back to a permissive pass.

## Upstream Production Dataset Pin (`research.md` R-08)

- **Repository**: `danielmiessler/SecLists`
- **Path**: `Passwords/Common-Credentials/100k-most-used-passwords-NCSC.txt`
- **Pinned Commit**: `1a7bb9127eca9e6ff2fc0301c597fe6e16a0cb56`
- **License**: MIT (`https://github.com/danielmiessler/SecLists/blob/master/LICENSE`)
- **Deployment override**: Supply `IDENTITY_COMMON_PASSWORDS_PATH` + `IDENTITY_COMMON_PASSWORDS_SHA256` pointing to the verified local SecLists artifact downloaded during approved CI/artifact build.
