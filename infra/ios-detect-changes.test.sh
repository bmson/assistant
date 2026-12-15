#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TEMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TEMP_DIR"' EXIT
mkdir -p "$TEMP_DIR/bin"

cat >"$TEMP_DIR/bin/git" <<'MOCK_GIT'
#!/usr/bin/env bash
set -euo pipefail
if [[ "$1" == diff && "${MOCK_GIT_FAIL:-false}" == true ]]; then
  exit 7
fi
case "$1" in
  rev-list) echo 'checkout base head'; exit 0 ;;
  merge-base) exit 0 ;;
  diff) ;;
  *) exit 2 ;;
esac
for index in $(seq 1 3000); do
  if [ "$index" -eq 93 ] && [ "${MOCK_IOS_CHANGE:-true}" = true ]; then
    printf '%s\0' 'apps/ios/Assistant/ChatView.swift'
  elif [ "$index" -eq 94 ] && [ "${MOCK_IOS_CHANGE:-true}" = helper ]; then
    printf '%s\0' 'infra/ios-detect-changes.sh'
  elif [ "$index" -eq 95 ] && [ "${MOCK_IOS_CHANGE:-true}" = native-helper ]; then
    printf '%s\0' 'infra/ios-native-controls.py'
  elif [ "$index" -eq 96 ] && [ "${MOCK_IOS_CHANGE:-true}" = native-control ]; then
    printf '%s\0' 'apps/ios/Assistant/Views/ApprovalsView.swift'
  elif [ "$index" -eq 97 ] && [ "${MOCK_IOS_CHANGE:-true}" = native-host ]; then
    printf '%s\0' 'apps/ios/AssistantUITestHost/FixtureApp.swift'
  elif [ "$index" -eq 98 ] && [ "${MOCK_IOS_CHANGE:-true}" = calendar-fixture ]; then
    printf '%s\0' 'apps/ios/AssistantUITests/HouseholdCalendarUITests.swift'
  elif [ "$index" -eq 99 ] && [ "${MOCK_IOS_CHANGE:-true}" = calendar-view ]; then
    printf '%s\0' 'apps/ios/Assistant/Views/GoogleCalendarConnectionView.swift'
  elif [ "$index" -eq 100 ] && [ "${MOCK_IOS_CHANGE:-true}" = noticing ]; then
    printf '%s\0' 'apps/ios/Assistant/Views/MoreView.swift'
  elif [ "$index" -eq 101 ] && [ "${MOCK_IOS_CHANGE:-true}" = shared-ui-tests ]; then
    printf '%s\0' 'apps/ios/AssistantUITests/MobileControlsUITests.swift'
  elif [ "$index" -eq 102 ] && [ "${MOCK_IOS_CHANGE:-true}" = wake-view ]; then
    printf '%s\0' 'apps/ios/Assistant/Views/PhoneHealthView.swift'
  elif [ "$index" -eq 103 ] && [ "${MOCK_IOS_CHANGE:-true}" = wake-model ]; then
    printf '%s\0' 'apps/ios/Assistant/Models/PhoneHealthSummary.swift'
  elif [ "$index" -eq 104 ] && [ "${MOCK_IOS_CHANGE:-true}" = wake-tests ]; then
    printf '%s\0' 'apps/ios/AssistantUITests/PhoneHealthUITests.swift'
  else
    printf 'docs/review/path-%04d.md\0' "$index"
  fi
done
MOCK_GIT
chmod +x "$TEMP_DIR/bin/git"

fixture_bytes="$(PATH="$TEMP_DIR/bin:$PATH" git diff --name-only base HEAD | wc -c | tr -d ' ')"
if [ "$fixture_bytes" -le 65536 ]; then
  echo "expected filename fixture to exceed 64 KiB, got $fixture_bytes bytes" >&2
  exit 1
fi

run_filter() {
  local event="$1" expect="$2" ios_change="${3:-true}" native_expect="${4:-false}" calendar_expect="${5:-false}" noticing_expect="${6:-false}"
  : >"$TEMP_DIR/output"
  EVENT_NAME="$event" \
    PR_HEAD_SHA=head BASE_SHA=base \
    GITHUB_OUTPUT="$TEMP_DIR/output" \
    MOCK_IOS_CHANGE="$ios_change" \
    PATH="$TEMP_DIR/bin:$PATH" \
    bash "$SCRIPT_DIR/ios-detect-changes.sh"
  grep -Fx "ios=$expect" "$TEMP_DIR/output" >/dev/null
  grep -Fx "native_controls=$native_expect" "$TEMP_DIR/output" >/dev/null
  grep -Fx "calendar_smoke=$calendar_expect" "$TEMP_DIR/output" >/dev/null
  grep -Fx "noticing=$noticing_expect" "$TEMP_DIR/output" >/dev/null
}

run_filter pull_request true
run_filter pull_request false false
run_filter pull_request true helper true true true
run_filter pull_request true native-helper true true true
run_filter pull_request true native-control true
run_filter pull_request true native-host true true true
run_filter pull_request true calendar-fixture true true true
run_filter pull_request true calendar-view false true
run_filter pull_request true wake-view false true
run_filter pull_request true wake-model false true
run_filter pull_request true wake-tests true true true
run_filter pull_request true noticing false false true
run_filter pull_request true shared-ui-tests true false true
run_filter push true noticing
run_filter workflow_dispatch true

: >"$TEMP_DIR/output"
if EVENT_NAME=pull_request PR_HEAD_SHA=head BASE_SHA=base GITHUB_OUTPUT="$TEMP_DIR/output" \
    MOCK_GIT_FAIL=true PATH="$TEMP_DIR/bin:$PATH" \
    bash "$SCRIPT_DIR/ios-detect-changes.sh"; then
  echo "expected git failure to fail the filter" >&2
  exit 1
fi
if [ -s "$TEMP_DIR/output" ]; then
  echo "git failure must not emit a false iOS result" >&2
  exit 1
fi

# Exercise real merge parents, including an independently advancing base.
git init -q -b main "$TEMP_DIR/repo"
cd "$TEMP_DIR/repo"
git config user.name Test
git config user.email test@example.invalid
git config commit.gpgsign false
views=apps/ios/Assistant/Views
mkdir -p "$views"
echo approval > "$views/ApprovalsView.swift"
echo calendar > "$views/GoogleCalendarConnectionView.swift"
git add .
git commit -qm base
event_base=$(git rev-parse HEAD)
git switch -qc feature
echo feature > notes.md
git add .
git commit -qm documentation
feature=$(git rev-parse HEAD)
git switch -q main
echo inherited > "$views/MoreView.swift"
git add .
git commit -qm 'independent native change'
git merge --no-ff -qm 'test merge' feature

check_tree() {
  local expected_head=$1
  shift
  : > "$TEMP_DIR/output"
  EVENT_NAME=pull_request BASE_SHA="$event_base" PR_HEAD_SHA="$expected_head" \
    GITHUB_OUTPUT="$TEMP_DIR/output" bash "$SCRIPT_DIR/ios-detect-changes.sh"
  diff -u <(printf '%s\n' "ios=$1" "native_controls=$2" "calendar_smoke=$3" "noticing=$4") "$TEMP_DIR/output"
}

check_tree "$feature" false false false false
check_tree "$event_base" true true true true  # wrong second parent
git switch -q feature
check_tree "$feature" true true true true     # direct head checkout

# A rename out of a selected path still removes an approval control.
git mv "$views/ApprovalsView.swift" archived-approval.swift
git commit -qm rename
feature=$(git rev-parse HEAD)
git switch -q main
git merge --no-ff -qm rename feature
check_tree "$feature" true true false false

git switch -q feature
git rm -q "$views/GoogleCalendarConnectionView.swift"
git commit -qm deletion
feature=$(git rev-parse HEAD)
git switch -q main
git merge --no-ff -qm deletion feature
check_tree "$feature" true false true false

echo "iOS change-filter tests passed"
