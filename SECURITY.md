# Security Policy

## Architecture & Trust Model

Assistant is designed for single-owner self-hosting with defense-in-depth boundaries:

- **Owner approval for outward actions**: Sending email or SMS, inviting people, messaging non-owners, and submitting external browser forms require explicit owner approval enforced in the tool dispatcher (`packages/tools/src/dispatcher.ts`). Every tool invocation records its risk classification and approval provenance.
- **Credential-minimized workers**: Browser automation (`workers/browser-job`), code execution (`workers/code-runner`), and document processing (`workers/document-processor`) run as isolated Cloud Run Jobs with bounded job payloads and scoped object-storage access—never main database or provider credentials.
- **Keyless service authentication**: Production internal callbacks and scheduled triggers use route-scoped Google OIDC tokens; GitHub Actions deployments authenticate via Workload Identity Federation without long-lived service-account keys.
- **Supply-chain & secret scanning**: CI enforces dependency audits (`pnpm audit`), Trivy secret and container vulnerability scanning, SPDX SBOM generation, and keyless Cosign signatures/attestations on every release image.

## Reporting a Vulnerability

Please **do not** open public issues or pull requests for security vulnerabilities.

Instead, report suspected vulnerabilities privately via [GitHub Private Vulnerability Reporting](https://github.com/bmson/assistant/security/advisories/new) or directly to the repository owner (`bmson@bmson.com`). Include reproduction steps, affected package or route paths, and impact assessment.
