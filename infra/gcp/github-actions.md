# Keyless GitHub Deployment Setup

Production releases run through [`.github/workflows/deploy.yml`](../../.github/workflows/deploy.yml) after `CI` succeeds on `main` (or via manual `workflow_dispatch` on `main`), using GitHub OIDC and Google Cloud Workload Identity Federation without long-lived service-account keys.

## Release Pipeline Shape

```text
plan ──▶ image (parallel per-image build, smoke, Trivy scan, SBOM, Cosign sign) ──▶ release
```

1. **`plan`**: Resolves the release commit SHA, verifies that manual dispatches passed `CI` on `main` (unless explicit audited `break_glass` is set), and computes the runtime image matrix from `assistant.config.ts` / `ASSISTANT_MODULES`.
2. **`image`**: Builds each container (`agent`, `web`, and enabled workers `browser`, `code`, `processor`), runs container smoke checks, scans with Trivy (`HIGH,CRITICAL`), generates an SPDX SBOM with Syft, pushes to Artifact Registry, and signs + attests the immutable digest with Cosign. Does **not** attach `environment: production`, preventing per-image GitHub deployment clutter.
3. **`release`**: Runs in the `production` GitHub environment, verifies the live Cloud Run installation is database-free Firestore (`PERSISTENCE_DRIVER=firestore`), checks Firestore point-in-time recovery / recent READY backup and composite indexes, holds Cloud Tasks/Scheduler/Pub/Sub delivery via `firestore-delivery-guard.py`, stages zero-traffic revisions, verifies readiness probes, promotes traffic with automatic rollback on failure, and optionally prunes obsolete revisions/images when `CURRENT_ONLY_CLEANUP=true`.

## One-Time Google Cloud Setup

Run as a Google Cloud project administrator after setting `PROJECT_ID` and `REPOSITORY`:

```sh
PROJECT_ID="your-project-id"
PROJECT_NUMBER="$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')"
REPOSITORY="owner/assistant"
POOL="github"
PROVIDER="github-actions"
DEPLOY_SA="assistant-github-deploy@${PROJECT_ID}.iam.gserviceaccount.com"

gcloud iam service-accounts create assistant-github-deploy \
  --project="$PROJECT_ID" --display-name="Assistant GitHub production deployer"

gcloud iam workload-identity-pools create "$POOL" \
  --project="$PROJECT_ID" --location=global --display-name="GitHub Actions"

gcloud iam workload-identity-pools providers create-oidc "$PROVIDER" \
  --project="$PROJECT_ID" --location=global --workload-identity-pool="$POOL" \
  --issuer-uri="https://token.actions.githubusercontent.com" \
  --attribute-mapping="google.subject=assertion.sub,attribute.repository=assertion.repository,attribute.ref=assertion.ref" \
  --attribute-condition="assertion.repository=='${REPOSITORY}' && assertion.ref=='refs/heads/main'"

gcloud iam service-accounts add-iam-policy-binding "$DEPLOY_SA" \
  --project="$PROJECT_ID" --role=roles/iam.workloadIdentityUser \
  --member="principalSet://iam.googleapis.com/projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/${POOL}/attribute.repository/${REPOSITORY}"

for ROLE in roles/artifactregistry.writer roles/run.admin roles/cloudscheduler.admin roles/cloudtasks.admin roles/pubsub.editor roles/datastore.viewer; do
  gcloud projects add-iam-policy-binding "$PROJECT_ID" \
    --member="serviceAccount:${DEPLOY_SA}" --role="$ROLE"
done

for RUNTIME_SA in assistant-agent assistant-web assistant-browser assistant-code assistant-processor assistant-internal-invoker; do
  gcloud iam service-accounts add-iam-policy-binding \
    "${RUNTIME_SA}@${PROJECT_ID}.iam.gserviceaccount.com" \
    --project="$PROJECT_ID" \
    --member="serviceAccount:${DEPLOY_SA}" \
    --role="roles/iam.serviceAccountUser"
done
```

## GitHub Repository Variables

Configure the installation targets as repository variables:

```sh
gh variable set GCP_PROJECT --body "$PROJECT_ID"
gh variable set GCP_REGION --body "us-west1"
gh variable set ARTIFACT_REPOSITORY --body "assistant"
gh variable set GCP_DEPLOY_SERVICE_ACCOUNT --body "$DEPLOY_SA"
gh variable set GCP_WORKLOAD_IDENTITY_PROVIDER --body "projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/${POOL}/providers/${PROVIDER}"
gh variable set PERSISTENCE_DRIVER --body "firestore"
```

## Retaining Only the Current Deployment (Optional)

To automatically prune superseded Cloud Run revisions and Artifact Registry images after a healthy rollout, grant the custom cleanup role (`infra/gcp/cleanup-role.yaml`) and set `CURRENT_ONLY_CLEANUP=true`:

```sh
gcloud iam roles create assistantDeploymentCleanup --project="$PROJECT_ID" \
  --file=infra/gcp/cleanup-role.yaml
gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member="serviceAccount:${DEPLOY_SA}" \
  --role="projects/${PROJECT_ID}/roles/assistantDeploymentCleanup" \
  --condition=None
gh variable set CURRENT_ONLY_CLEANUP --body true
```

Preview locally at any time without deleting resources:

```sh
python3 infra/gcp/cleanup-current.py --project "$PROJECT_ID" --region us-west1 --repository assistant
```
