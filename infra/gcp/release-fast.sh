#!/usr/bin/env bash
# Fast single-service release for day-to-day web iteration:
#   bash infra/gcp/release-fast.sh web
set -euo pipefail

TARGET="${1:-}"
case "$TARGET" in
  web) ;;
  *)
    echo "usage: bash infra/gcp/release-fast.sh web" >&2
    echo "" >&2
    echo "Builds and rolls out the web service when contracts and environment are unchanged." >&2
    echo "Use infra/gcp/release.sh when agent code, indexes, or environment variables changed." >&2
    exit 2
    ;;
esac

# shellcheck source=infra/gcp/release-staged-services.sh
source "$(dirname "${BASH_SOURCE[0]}")/release-staged-services.sh"

ENV_FILE="${ASSISTANT_ENV_FILE:-.env}"
envval() {
  [ -f "$ENV_FILE" ] || return 0
  { grep -E "^$1=" "$ENV_FILE" || true; } | head -1 | cut -d= -f2-
}
PROJECT="${GCP_PROJECT:-$(envval GCP_PROJECT)}"
if [ -z "$PROJECT" ]; then
  PROJECT="$(gcloud config get-value project 2>/dev/null || true)"
fi
[ -n "$PROJECT" ] || { echo "Set GCP_PROJECT in ${ENV_FILE}, your shell, or gcloud config" >&2; exit 1; }
REGION="${GCP_REGION:-$(envval GCP_LOCATION)}"
REGION="${REGION:-us-west1}"
REPO="${ARTIFACT_REPOSITORY:-$(envval ARTIFACT_REPOSITORY)}"
REPO="${REPO:-assistant}"
TAG="${IMAGE_TAG:-$(git rev-parse --short=12 HEAD)}"

if [[ ! "$TAG" =~ ^[a-zA-Z0-9._-]+$ ]]; then
  echo "IMAGE_TAG may contain only letters, digits, '.', '_' and '-'." >&2
  exit 2
fi

IMAGE_ROOT="${REGION}-docker.pkg.dev/${PROJECT}/${REPO}"
export IMAGE_ROOT
SERVICE="assistant-${TARGET}"

# shellcheck source=infra/gcp/release-persistence.sh
source "$(dirname "${BASH_SOURCE[0]}")/release-persistence.sh"
RELEASE_PERSISTENCE_DRIVER="$(resolve_release_persistence)" || exit $?
export RELEASE_PERSISTENCE_DRIVER
export RELEASE_COMPONENTS=web RELEASE_SCHEMA_UNCHANGED=true RELEASE_MODULES=none
release_validate_worker_override || exit $?
release_preflight_compatibility web

echo "── building ${TARGET}:${TAG} (single image)"
gcloud builds submit . \
  --project "$PROJECT" \
  --config "infra/gcp/cloudbuild-${TARGET}.yaml" \
  --substitutions "^@@^_REGION=${REGION}@@_REPO=${REPO}@@_TAG=${TAG}" \
  --quiet

echo "── staging, probing, and promoting ${SERVICE}"
release_staged_services

echo ""
echo "${SERVICE} ${TAG} is live"
gcloud run services describe "$SERVICE" \
  --project "$PROJECT" --region "$REGION" --format='value(status.url)'
