# Assistant

A self-hostable personal AI assistant with a native iOS client, persistent memory, connected service modules, durable background workflows, and strict owner approval before any outward-facing action.

## Highlights

- **Native iOS + Web Console**: SwiftUI iPhone app (`apps/ios`) with voice/Talk mode, Live Activities, and rich generative cards, paired with a Next.js owner console (`apps/web`) for pairing, passkey security, settings, and read-only audit.
- **Approval-Gated Autonomy**: Autonomous execution is restricted to public reads and the assistant's own workspace. Sending email or SMS, inviting people, contacting non-owners, and submitting external forms require explicit owner approval enforced in code.
- **Modular Capabilities**: Compose only the integrations you want (`google`, `reminders`, `search`, `sms`, `watches`, `browser`, `code`, `documents`) via `assistant.config.ts` or `ASSISTANT_MODULES`.
- **Isolated Execution Workers**: Browser automation, sandboxed code execution, and document extraction run as separate, credential-minimized jobs without database or provider secrets.
- **Serverless Cloud Run Architecture**: Production runs scale-to-zero on Google Cloud Run + Firestore + Cloud Tasks + Cloud Scheduler, deployed keylessly via GitHub OIDC Workload Identity Federation.

## Architecture

```text
apps/ios ──▶ apps/web ──▶ packages/application ─┐
                                                ├── packages/core ──▶ packages/persistence
             apps/agent ──▶ packages/tools ─────┘                          │
                 │                                                         ▼
                 └──▶ workers/{browser-job,code-runner,document-processor} packages/firestore

all processes ──▶ packages/config (.env / Google Secret Manager)
```

| Workspace              | Purpose                                                                                  |
| :--------------------- | :--------------------------------------------------------------------------------------- |
| `apps/ios`             | Native SwiftUI iOS client (`Assistant.xcodeproj`) and Live Activity extension            |
| `apps/web`             | Next.js owner console, passkey/OAuth authentication, and `/api/mobile/v1` gateway        |
| `apps/agent`           | HTTP ingress, durable task executor, proactive sweep, and module composition root        |
| `packages/config`      | Single typed configuration schema shared across all runtimes                             |
| `packages/core`        | Domain workflows, memory & knowledge graph, proactive briefings/pulse, and model routing |
| `packages/application` | Presentation-agnostic use cases and serializable view models                             |
| `packages/persistence` | Storage-agnostic repository ports, domain records, and contract suites                   |
| `packages/firestore`   | Production Google Cloud Firestore persistence adapter                                    |
| `packages/tools`       | Risk-classified tool registry and approval-enforcing dispatcher                          |
| `packages/modules`     | Optional capability modules (`google`, `sms`, `watches`, `reminders`, `search`, etc.)    |
| `packages/setup`       | Interactive setup, Cloud Run provisioning helpers, and consumer install tooling          |
| `workers/*`            | Isolated `browser-job`, `code-runner`, and `document-processor` worker containers        |
| `infra/*`              | Dockerfiles, Terraform consumer module, and Cloud Run release scripts                    |

> **Persistence note**: Production runs exclusively on Firestore (`PERSISTENCE_DRIVER=firestore`). The legacy PostgreSQL adapter (`packages/db`) is frozen and being removed in stages—see [Retiring PostgreSQL](docs/postgres-retirement.md).

## Quick Start

### Local Development

Prerequisites: Node.js 22+, `pnpm` 10+, Docker (for local test/dev services or the Firestore emulator), and an [OpenRouter](https://openrouter.ai/settings/keys) or Vertex AI model credential.

```sh
corepack enable
pnpm install
pnpm setup -- --owner-name="Your Name" --owner-email=you@example.com --assistant-email=assistant@example.com
# Add OPENROUTER_API_KEY to .env
pnpm config:check
```

To launch the local container stack:

```sh
docker compose up --build
```

Open `http://localhost:3000`. Ports bind to loopback only, and the local Compose profile restricts development auth bypass strictly to loopback.

### Native iOS App

Open `apps/ios/Assistant.xcodeproj` in Xcode 26+ and run the `Assistant` scheme on an iPhone or Simulator:

- **Local server**: Point the app at `http://localhost:3000`.
- **Deployed server**: Open **Settings → Mobile app** in the web console to generate a one-time device access key and store it in the iOS Keychain. See [`apps/ios/README.md`](apps/ios/README.md).

## Capabilities & Configuration

The base platform includes chat, long-running memory, knowledge graph, goals, missions, approvals, and schedules. Optional modules are declared in [`assistant.config.ts`](assistant.config.ts) and can be narrowed at runtime:

```dotenv
ASSISTANT_MODULES=google,reminders,search
```

Available modules: `browser`, `code`, `documents`, `google`, `reminders`, `search`, `sms`, `watches` (or `all` / `minimal`). Run `pnpm config:check` to verify module readiness without printing secret values, or `pnpm modules:plan --billing` to inspect Cloud Run resource impact. All environment variables are documented in [`.env.example`](.env.example).

## Deploying on Google Cloud Run

Provisioning uses Terraform (`infra/gcp/consumer/terraform`) and guided setup commands, with keyless continuous delivery from GitHub Actions (`deploy.yml` → `infra/gcp/release.sh`):

```sh
gcloud auth login
gcloud config set project YOUR_PROJECT_ID

pnpm consumer:prepare
pnpm consumer:install
```

Subsequent production rollouts stage candidate Cloud Run revisions with zero traffic, verify health/readiness/index/backup gates, and promote atomically:

```sh
bash infra/gcp/release.sh          # Full paired agent + web + worker release
bash infra/gcp/release-fast.sh web # Fast web-only iteration when contracts are unchanged
```

See [Keyless GitHub deployment setup](infra/gcp/github-actions.md) and [Self-hosting guide](docs/self-hosting.md).

## Development Commands

```sh
pnpm lint             # Biome, package boundaries, frozen migrations, Firestore suite, and contracts
pnpm typecheck        # Workspace packages and operational scripts
pnpm test             # Unit and integration suites
pnpm test:firestore   # Firestore emulator persistence and replay suite
pnpm test:questions   # Audited-question regression suite
pnpm build            # Production workspace builds
pnpm format           # Format repository with Biome
pnpm config:check     # Validate configuration and module readiness
```

## Security

See [`SECURITY.md`](SECURITY.md) for the trust boundary architecture and private vulnerability reporting instructions.

## Documentation

Browse the full [Documentation Index](docs/README.md), including:

- [Product Guide](docs/product-guide.md) & [Design System](docs/design-system.md)
- [Platform Architecture](docs/architecture.md) & [System Reference](docs/system-reference.md)
- [Capabilities & Tool Catalog](docs/capability-reference.md) & [Optional Modules](docs/modules.md)
- [Proactive Assistant Program](docs/proactive/README.md)
- [Operations & Supply-Chain Verification](docs/operations.md) & [Recovery](docs/recovery.md)

## License

Released under the [MIT License](LICENSE).
