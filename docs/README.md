# Assistant Documentation

Start with the [Product Guide](product-guide.md) for the user experience and page catalog, then use the [System Reference](system-reference.md) and [Platform Architecture](architecture.md) to explore package boundaries, memory, and runtime flows.

## Core Guides

- [Product Intent & Page Guide](product-guide.md) — vocabulary, web console routes, native iOS destinations, and settings flows.
- [Platform Architecture](architecture.md) — monorepo package boundaries (`pnpm check:boundaries`) and how to extend modules.
- [System Architecture & Decisions](system-reference.md) — execution flows, memory layers, trust model, deployment, and decision register.
- [Capabilities & Integrations](capability-reference.md) — capability families, tool catalog, and external dependencies.
- [Design System](design-system.md) — typography, layout, color tokens, and interaction guidelines.
- [Product Gaps & Acceptance Criteria](product-gaps.md) — open product delivery items and verification criteria.

## Modules, Models & Generative UI

- [Optional Modules & Readiness](modules.md)
- [Model Routing & Provider Connections](model-routing.md)
- [Google / Vertex AI Provider](google-model-provider.md)
- [Model Evaluation & Cost Benchmarks](model-evaluation.md)
- [Generative Cards & UI](generative-ui.md)
- [MCP OAuth Connections](mcp-oauth.md)
- [GitHub App Repository Reads](github-app-repository-reads.md)
- [Google Calendar Event Creation](google-calendar-event-creation.md)

## Conversation, Memory & Proactive Initiative

- [Long-Running Chat Memory & GraphRAG](long-running-chat-memory.md)
- [Memory Supersession & Immediate Correction](memory-supersession.md)
- [Temporal Validity](temporal-validity.md)
- [Knowledge Graph Improvements](knowledge-graph-improvements.md)
- [Request Continuity & Checklists](request-continuity.md)
- [Anticipation Layer, Watches & Briefings](anticipation-layer.md)
- [Durable Pulse Admission & Delivery Limits](durable-pulse-admission.md)
- [Situation Packs](situation-packs.md)
- [Chat Voice & Operational Notices](chat-voice.md)
- [On-Device Speech & Talk Mode](on-device-speech.md)
- [Outgoing Phone Calls](phone-calls.md)

## Proactive Assistant Program

- [Program Index & Status Board](proactive/README.md)
- [Current System & Known Gaps](proactive/current-system.md)
- [Target Design](proactive/target-design.md)
- [Phase 0 Briefs](proactive/phase-0-briefs.md), [Phase 2 Briefs](proactive/phase-2-briefs.md), and [Backlog](proactive/backlog.md)
- [Golden-Signal Benchmark](proactive/golden-signals.md)

## Self-Hosting, Cloud Run & Operations

- [Self-Hosting on Google Cloud Run](self-hosting.md)
- [Keyless GitHub Actions Deployment](../infra/gcp/github-actions.md)
- [Google OAuth Setup](../infra/gcp/oauth-setup.md)
- [Operations & Supply-Chain Verification](operations.md)
- [Backup, Restore & Recovery](recovery.md) and [Retention Policy](../infra/gcp/recovery-retention.md)
- [Cost Tracking & Operation Budgets](cost-tracking.md)
- [Runtime Support Matrix](runtime-support-matrix.md)
- [Audit Investigations](audit-investigations.md)
- [Captured Model-Output Review](llm-output-review.md)
- [Self-Improvement Flow](self-improvement-flow.md) & [Automatic Self-Repair](self-repair.md)
- [Picomatch Dependency Hardening](picomatch-hardening.md)

## Consumer Installation & Firestore Persistence

- [Firestore Consumer Install Plan](firestore-consumer-install-plan.md)
- [Firestore Implementation Status](firestore-implementation-status.md)
- [Retiring PostgreSQL](postgres-retirement.md)
- [Consumer Install Preview](consumer-install-preview.md), [Preparation](consumer-prepare.md), [Image Publish](consumer-image-publish.md), and [Runtime Seed](consumer-runtime-seed.md)
- [Owner Claim, Passkeys & Devices](consumer-owner-passkeys.md)
- [Fresh-Account Pilot](consumer-fresh-account-pilot.md) & [Vertex Model Probe](consumer-vertex-model-probe.md)
- [Consumer Terraform Module](../infra/gcp/consumer/terraform/README.md)
- [Firestore Package](../packages/firestore/README.md), [Agent Runtime Inventory](firestore-agent-runtime-inventory.md), and [Web Route Inventory](firestore-web-route-inventory.md)
- [Cutover Acceptance Checklist](firestore-cutover-checklist.md), [Workspace Migration](workspace-migration.md), [Source Write Fence](firestore-source-write-fence.md), [Production Export](firestore-production-export.md), and [Production Import](firestore-production-import.md)

## Native iOS, QA & Brand

- [iOS App Setup, Pairing & Tests](../apps/ios/README.md)
- [iOS Shipping](../apps/ios/docs/shipping.md), [Figma Design Contract](../apps/ios/docs/figma-design-contract.md), [Render Cost Rules](../apps/ios/docs/render-cost.md), [Graph Performance](../apps/ios/docs/graph-performance.md), and [iOS Visual QA](../apps/ios/docs/visual-qa.md)
- [iOS Visual Consistency QA](ios-visual-consistency-qa.md)
- [Chat Readability QA](chat-readability-qa.md) & [Visual QA Fixtures](visual-qa-fixtures.md)
- [Complex Workflow Test Matrix](complex-workflow-test-matrix.md) & [Question Regression Checks](testing/question-regression.md)
- [Brand Assets](brand/README.md) & [Brand QA](brand/QA.md)
