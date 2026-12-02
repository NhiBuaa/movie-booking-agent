<p align="center">
  <a href="README.md">English</a> | <a href="README.vi.md">Tiếng Việt</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="apps/customer-web/public/brand/cinoragent-mark.svg">
    <img src="docs/04-standards/assets/cinoragent/cinoragent-mark-black.svg" alt="" width="64" height="64">
  </picture>
</p>

<h1 align="center">CINORAGENT</h1>

<p align="center"><strong>From movie discovery to the seat you want.</strong></p>

<p align="center">A cinema booking platform for one operator or chain, built around Customer Web and the Buaa AI assistant.</p>

<p align="center">
  <a href="#product-preview">Preview</a> · <a href="#quick-start">Quick Start</a> · <a href="#system-architecture">Architecture</a> · <a href="#development--documentation">Documentation</a>
</p>

## Product Preview

![Cinoragent Customer Web homepage with the shared navigation and featured movie](docs/01-overview/assets/customer-web-home.jpg)

Customer Web homepage captured from a local build with sample movie data.

## Overview

Cinoragent brings film discovery, cinema listings, showtimes, and the booking flow into one experience. Buaa AI is designed to help moviegoers narrow down options and propose a booking. The customer confirms the action, and Cinema Core is the designated authority for seat availability, payment, and ticket issuance. [Product scope](PROJECT-OVERVIEW.md) · [Product model](docs/03-product/use-cases.md)

## Key Features

- **Implemented:** Responsive Customer Web with film discovery and cinema details backed by sample data. Customer Web and Identity Service support account registration (`A-01`), email verification (`A-02`), sign-in with email or a Vietnamese phone number (`A-03`), session management, and 3-step Email OTP password recovery (`A-05` / `008` Wave 1, backed by Notification Claim Check, Ferrari Dark Cinema OTP email template, and Edge Signer in Docker Compose dev).
- **Simulated:** Buaa AI uses client-side rules and fixtures (Agent Python package holds `008` Pydantic schemas). Seat holds, orders, payments, and QR tickets use in-memory adapters on the Web (Cinema Core holds the `008` session-revocation projection and guard, but still lacks the 3 `R5` booking handlers).
- **Planned:** An LLM-backed Agent Service runtime, live Cinema Core booking transactions, Customer Mobile (`008` Wave 2), and Organizer Web and Mobile.

## Quick Start

Run commands from the repository root. Local Node.js tools require Node.js `>=24.19.0 <25` and npm `>=11`.

### Customer Web only

```bash
npm ci
npm run dev --workspace=apps/customer-web
```

Open `http://localhost:3000` to explore the public pages. Sign-in and registration require Identity Service.

### Docker Compose with Identity

With Docker and Compose v2, start Customer Web, Identity and Notification with PostgreSQL, Redis, Debezium and Kafka. The seed profile creates sample test accounts.

```bash
docker compose -f docker-compose.dev.yml --profile seed up --build
```

Open `http://localhost:3000`. The development stack publishes database and Redis ports on the host. Follow the [local setup guide](docs/07-guides/local-auth-and-docker.md) for network settings, test accounts, and shutdown.

## Development Status

| Area | Status | Scope |
| --- | --- | --- |
| Customer Web and Identity | Implemented | Public UI, account registration (`007`), sign-in (`A-03`), sessions, and 3-step OTP password recovery (`008` Wave 1) with Sakuga `Input`, `Button – Primary/Secondary`, `Tabs`, and `Checkbox` (`ADR-0037`). Public listings use sample data. |
| Notification (`008` Email OTP) | Implemented (Wave 1 / dev) | Claim Check + MAC worker, Ferrari Dark Cinema HTML OTP email ([`otp-email-template.ts`](services/notification-service/src/infrastructure/otp-email-template.ts)), Svix `email.failed` reconciliation, `dev-mailbox` (`:8025`). Production delivery for A-05 remains gated. |
| Booking, payments, and QR tickets | Simulated | In-memory booking adapters and payment confirmation for the local flow (Cinema Core holds `008` revocation projection/guard; lacks 3 `R5` write handlers). |
| Buaa AI | Simulated | Rule-based conversation demo in Customer Web (Agent Python package holds `008` Pydantic schemas). |
| Email verification (A-02) | Phase 1 implemented | Customer Web and the Identity-to-Notification delivery pipeline. See the [setup and acceptance guide](docs/05-specs/009-email-verification/quickstart.md). |
| Live transactions and other apps | Planned | live Cinema Core `R5` and Agent runtimes, Customer Mobile (`008` Wave 2), Organizer Web, and Organizer Mobile. |

**In the code today.** Identity writes the customer account, role assignment, and `CUSTOMER_REGISTERED` outbox event in one PostgreSQL transaction. Protected booking routes verify the customer’s session and ownership on the server. [Registration implementation](services/identity-service/src/routes/register-customer.ts) · [BFF specification](docs/05-specs/002-web-bff-routes/spec.md)

See [current context](CONTEXT.md) and the [password recovery specification](docs/05-specs/008-password-recovery/spec.md) for details.

## System Architecture

### Target Architecture

The target connects four apps to seven business services. Cinema Core owns seat availability, pricing, holds, payment confirmation, and ticket issuance. Access to each service depends on the app and the caller’s permissions. [Target service design](docs/05-specs/004-service-decomposition/spec.md)

```mermaid
flowchart TD
    Apps["Customer and Organizer apps / BFFs"]
    Apps -->|"Conversation"| Agent["Agent"]
    Apps -->|"Commands and queries"| Core["Cinema Core"]
    Apps -->|"Accounts and sessions"| Identity["Identity & Access"]
    Apps -->|"Film content"| Catalog["Catalog"]
    Apps -->|"Reviews and favorites"| Community["Community"]
    Apps -->|"Reports"| Reporting["Reporting"]
    Agent -->|"Authorized queries"| Core
    Core -.->|"Booking events"| Notification["Notification"]
    Identity -->|"Account email requests"| Notification
    Core -.->|"Operational data"| Reporting
```

**Booking through Buaa AI (target flow)**

1. Buaa AI queries Cinema Core within the caller’s permissions and proposes a booking.
2. The customer confirms the proposal. The app or its backend for frontend (BFF) submits the booking command under the customer’s identity with an operation ID.
3. Cinema Core checks permissions and booking conditions and returns the authoritative result. The app or BFF verifies the response before showing the outcome or passing it back to Buaa AI.

The target design covers time-limited seat holds, payment reconciliation, and verifiable ticket issuance. [Architecture flows and transaction boundaries](docs/05-specs/004-service-decomposition/spec.md#5-luồng-kiến-trúc-quan-trọng)

## Technology Stack

| Layer | In use | Selected for the target design |
| --- | --- | --- |
| Apps | Next.js App Router, React, TypeScript, CSS Modules | React Native and Expo Router for mobile. React, Vite, and TanStack Router for Organizer Web. |
| Identity and services | Node.js, Better Auth, Drizzle ORM, PostgreSQL, Redis, Edge Signer, Resend (Notification Wave 1) | NestJS and Fastify for Cinema Core. Debezium and Kafka for production event flows. |
| Agent and email | Client-side rules and sample data in Customer Web; Agent Pydantic v2 schemas (`008`) | Python, FastAPI, LangGraph, and Cloudflare Workers AI for Agent runtime; full Resend suite (`A-02`+) & production webhook ingress. |
| Contracts and tooling | Zod, npm workspaces, Docker Compose, GitHub Actions | See the [ADR index](docs/06-decisions/README.md) for selection and rollout context. |

## Development & Documentation

- `apps/` contains Customer Web and product briefs for the other apps.
- `services/` contains Identity Service and responsibility briefs for the other services.
- `packages/` contains shared contracts, design tokens, UI, and logic.
- `docs/` contains architecture, product models, specifications, decisions, and guides.

| Command | Purpose |
| --- | --- |
| `npm run test:all` | Contract and Customer Web tests. |
| `npm run test:identity:unit` | Identity unit and HTTP boundary tests. |
| `npm run test:identity` | Identity suite including PostgreSQL and Redis integration through Testcontainers. Requires Docker. |
| `npm run test:notification` / `npm run test:edge-signer` / `npm run test:cinema-core` | Wave 1 `008` suites for Notification (Claim Check, `otp-email-template`, Svix), Edge Signer HMAC proxy, and Cinema Core revocation projection/guard. |
| `.venv\Scripts\pytest.exe services/agent-service/tests -v` | Agent Service `008` Pydantic v2 contract tests (when Python `.venv` is set up). |
| `npm run typecheck` / `npm run build` | Check all 7 TypeScript workspaces and build Customer Web. |
| `npm run test:e2e --workspace=apps/customer-web` | Run Playwright against a running Web instance. Use the local setup guide for browser and Identity test prerequisites. |

[GitHub Actions CI](.github/workflows/ci.yml) runs tests, type checks, the Customer Web build, Identity integration tests, Docker validation, and documentation checks on PRs to `main` and pushes to `main`. Web Playwright runs separately. Automated deployment is outside this workflow.

[Documentation map](docs/README.md) · [Design system](DESIGN.md) · [Motion standard](docs/04-standards/motion-design.md) · [Developer tools](docs/07-guides/development-tools.md)

## Roadmap & License

Follow [GitHub Issues](https://github.com/NhiBuaa/movie-booking-agent/issues) for work status and the [specification index](docs/05-specs/README.md) for feature scope. The repository currently has no project-level license file.
