#!/usr/bin/env bash
set -Eeuo pipefail
proof="$(realpath "$1")"
historical_source=178c89c9c1475ca4189d7e8a31229c06f6866238
schema="${CANDIDATE_SCHEMA:-162}"
case "$schema" in
  162) predecessor_source=dcb8727bf161591db53ceaf3e768ccdc8f48b862 ;;
  163) predecessor_source=b21488f8e3100910a2296d33e87a693b4f619b12 ;;
  165) predecessor_source=7d83a66a4d59f7cb66b8be48ecb301d7bd8f9ed6 ;;
  166) predecessor_source=665cf0e2dee304bb5e66a536093cc665e96d490b ;;
  167) predecessor_source=fd764e4e05798b7de39988924d5a5d0106cff849 ;;
  168) predecessor_source=84e1f93e0cc23f8f82a547e4a5d110dd5a172285 ;;
  169) predecessor_source=02a164b4c029dafba73599d29e7dc19cdb985e86 ;;
  170) predecessor_source=8993f59aa2149495ccf4d738c91a9fc3fa23f66e ;;
  177) predecessor_source=6a07df4987fb4e3f98be3f2f506e174d72f5ed35 ;;
  *) printf 'Unsupported audit qualification schema: %s\n' "$schema" >&2; exit 1 ;;
esac
predecessor_schema=$((schema - 1))
if [[ "$schema" == 177 ]]; then predecessor_schema=170; fi
saved=sha256:6ad75e8d75284c9e627e47a7756d977d5f88e7c4f620d5d96fa9fbf7ee96015a
if [[ "$schema" == 162 ]] && docker image inspect "$saved" >/dev/null 2>&1; then
  image="$saved"
  mode=exact-saved-local-image
  image_source="$historical_source"
else
  predecessor="$(realpath "$2")"
  [[ "$(git -C "$predecessor" rev-parse HEAD)" == "$predecessor_source" ]]
  [[ -z "$(git -C "$predecessor" status --porcelain)" ]]
  tag="local/weekly-audit-0${predecessor_schema}-migration:$predecessor_source"
  docker buildx build --platform linux/amd64 --load \
    --label "org.opencontainers.image.revision=$predecessor_source" \
    --file "$predecessor/infra/docker/migrate.Dockerfile" --tag "$tag" "$predecessor" \
    >"$proof/0${predecessor_schema}-rebuild.log" 2>&1
  image="$(docker image inspect "$tag" --format '{{.Id}}')"
  mode=rebuild-from-pinned-source
  image_source="$predecessor_source"
fi
export H2_PREDECESSOR_IMAGE="$image" H2_PREDECESSOR_MODE="$mode" H2_PREDECESSOR_SOURCE="$image_source"
export ASSISTANT_TEST_NO_EXTERNAL_CREDENTIALS=1
export NODE_OPTIONS="--import=$PWD/scripts/deny-test-egress.mjs"
pnpm exec tsx scripts/qualify-weekly-audit-0162.ts "$proof"
