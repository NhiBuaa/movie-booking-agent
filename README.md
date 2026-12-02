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

- **Implemented:** Responsive Customer Web with film discovery and cinema details backed by sample data. The Web and Identity Service support account registration, email verification, sign-in with email or a Vietnamese phone number, and session management.
- **Simulated:** Buaa AI uses client-side rules and fixtures. Seat holds, orders, payments, and QR tickets use in-memory adapters on the Web.
- **Planned:** An LLM-backed Agent Service, live Cinema Core transactions, other transactional email flows, Customer Mobile, and Organizer Web and Mobile.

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
| Customer Web and Identity | Implemented | Public UI, account registration, sign-in, and sessions. Public listings use sample data. |
| Booking, payments, and QR tickets | Simulated | In-memory booking adapters and payment confirmation for the local flow. |
| Buaa AI | Simulated | Rule-based conversation demo in Customer Web. |
| Password recovery | In development | Specification and draft plan. The current screen indicates that recovery is unavailable. |
| Email verification (A-02) | Phase 1 implemented | Customer Web and the Identity-to-Notification delivery pipeline. See the [setup and acceptance guide](docs/05-specs/009-email-verification/quickstart.md). |
| Live transactions and other apps | Planned | Independent Cinema Core and Agent runtimes, Customer Mobile, Organizer Web, and Organizer Mobile. |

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
| Identity and data | Node.js, Better Auth, Drizzle ORM, PostgreSQL, Redis | NestJS and Fastify for Cinema Core. Debezium and Kafka for selected event flows. |
| Agent and email | Client-side rules and sample data in Customer Web | Python, FastAPI, LangGraph, and Cloudflare Workers AI for the Agent. Resend for transactional email. |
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
| `npm run typecheck` / `npm run build` | Check TypeScript workspaces and build Customer Web. |
| `npm run test:e2e --workspace=apps/customer-web` | Run Playwright against a running Web instance. Use the local setup guide for browser and Identity test prerequisites. |

[GitHub Actions CI](.github/workflows/ci.yml) runs tests, type checks, the Customer Web build, Identity integration tests, Docker validation, and documentation checks on PRs to `main` and pushes to `main`. Web Playwright runs separately. Automated deployment is outside this workflow.

[Documentation map](docs/README.md) · [Design system](DESIGN.md) · [Motion standard](docs/04-standards/motion-design.md) · [Developer tools](docs/07-guides/development-tools.md)

## Roadmap & License

Follow [GitHub Issues](https://github.com/NhiBuaa/movie-booking-agent/issues) for work status and the [specification index](docs/05-specs/README.md) for feature scope. The repository currently has no project-level license file.
