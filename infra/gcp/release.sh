#!/usr/bin/env bash
# Normal production release entry point. Confirms that the live Cloud Run
# services run Firestore, then hands over to release-firestore.sh.
#
# PostgreSQL is retired (docs/postgres-retirement.md). An installation whose
# live services still run PostgreSQL is refused before anything changes.
set -euo pipefail

RELEASE_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=infra/gcp/release-persistence.sh
source "${RELEASE_ROOT}/release-persistence.sh"

PROJECT="${GCP_PROJECT:?Set GCP_PROJECT to the Google Cloud project id}"
REGION="${GCP_REGION:-us-west1}"

DRIVER="$(resolve_release_persistence)" || exit $?
export RELEASE_PERSISTENCE_DRIVER="$DRIVER"
echo "Release path: ${DRIVER} (live services)"
case "$DRIVER" in
  firestore) exec bash "${RELEASE_ROOT}/release-firestore.sh" ;;
  postgres)
    echo "The live services still run PostgreSQL, which is retired (docs/postgres-retirement.md)." >&2
    echo "Move this installation to Firestore before releasing; nothing was changed." >&2
    exit 1
    ;;
esac
echo "Unexpected persistence driver '${DRIVER}'." >&2
exit 1
