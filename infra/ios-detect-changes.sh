#!/usr/bin/env bash
set -euo pipefail

# Only a pull request can arrive here without an iOS change; the push and
# dispatch triggers already imply one.
if [ "${EVENT_NAME:?EVENT_NAME is required}" != "pull_request" ]; then
  printf '%s\n' ios=true native_controls=false calendar_smoke=false noticing=false >> "${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"
  exit 0
fi

# A rerun can check out a merge prepared after the event's base advanced.
# Only skip phases when this is the expected PR head merged into its base.
parents="$(git rev-list --parents -n 1 HEAD)" || parents=""
read -r checkout base head extra <<<"$parents"
if [[ -z "$head" || -n "$extra" || "$head" != "${PR_HEAD_SHA:-}" || -z "${BASE_SHA:-}" ]] ||
    ! git merge-base --is-ancestor "$BASE_SHA" "$base"; then
  echo "Unexpected PR checkout; selecting all iOS checks." >&2
  printf '%s\n' ios=true native_controls=true calendar_smoke=true noticing=true >> "$GITHUB_OUTPUT"
  exit 0
fi

# Capture the complete list before matching. grep -q can close its input early;
# with pipefail that turns a successful match into git's SIGPIPE status on large
# diffs and makes this required check appear skipped.
# Treat renames as deletion plus addition, so both paths select phases.
# Replace embedded newlines before converting Git's NUL record separators.
changed_paths="$(git diff --no-renames --name-only -z "$base" "$checkout" -- | tr '\n\000' '?\n')"
if grep -Eq '^(apps/ios/|\.github/workflows/ios\.yml$|infra/ios-detect-changes\.sh$|infra/ios-detect-changes\.test\.sh$|infra/ios-native-controls\.py$)' <<<"$changed_paths"; then
  echo "ios=true" >> "$GITHUB_OUTPUT"
else
  echo "ios=false" >> "$GITHUB_OUTPUT"
fi

# The isolated control matrix is narrower than the ordinary iOS suite. Changes
# elsewhere in the app keep their existing ordinary build/test coverage.
if grep -Eq '^(apps/ios/AssistantUITestHost/|apps/ios/AssistantUITests/|apps/ios/Assistant\.xcodeproj/project\.pbxproj$|apps/ios/Assistant\.xcodeproj/xcshareddata/xcschemes/AssistantUIFixtures\.xcscheme$|apps/ios/Assistant/(AppModel\.swift|Views/ApprovalsView\.swift|Components/(MessageBubble|ApprovalRequestHeader)\.swift|Design/AssistantTheme\.swift|Models/APIModels\.swift|Networking/APIClient\.swift)$|\.github/workflows/ios\.yml$|infra/ios-native-controls\.py$|infra/ios-detect-changes(\.test)?\.sh$)' <<<"$changed_paths"; then
  echo "native_controls=true" >> "$GITHUB_OUTPUT"
else
  echo "native_controls=false" >> "$GITHUB_OUTPUT"
fi

# Reuse the settings fixture build for consent and local wake timing checks.
if grep -Eq '^(apps/ios/AssistantUITestHost/|apps/ios/AssistantUITests/(HouseholdCalendar|PhoneHealth)UITests\.swift$|apps/ios/Assistant\.xcodeproj/(project\.pbxproj|xcshareddata/xcschemes/AssistantUIFixtures\.xcscheme)$|apps/ios/Assistant/(AppModel\.swift|Views/(GoogleCalendarConnectionView|PhoneHealthView)\.swift|Models/(GoogleCalendarConnection|PhoneHealthSummary)\.swift|Networking/APIClient\.swift)$|\.github/workflows/ios\.yml$|infra/ios-native-controls\.py$|infra/ios-detect-changes(\.test)?\.sh$)' <<<"$changed_paths"; then
  echo "calendar_smoke=true" >> "$GITHUB_OUTPUT"
else
  echo "calendar_smoke=false" >> "$GITHUB_OUTPUT"
fi

# Noticing has its own fixture smoke in the ordinary PR check. Approval-only
# changes and the duplicate push check do not need to run that fixture.
if grep -Eq '^(apps/ios/AssistantUITestHost/|apps/ios/AssistantUITests/|apps/ios/Assistant\.xcodeproj/project\.pbxproj$|apps/ios/Assistant\.xcodeproj/xcshareddata/xcschemes/AssistantUIFixtures\.xcscheme$|apps/ios/Assistant/(AppModel\.swift|Views/MoreView\.swift|Design/AssistantTheme\.swift|Models/APIModels\.swift|Networking/APIClient\.swift)$|\.github/workflows/ios\.yml$|infra/ios-native-controls\.py$|infra/ios-detect-changes(\.test)?\.sh$)' <<<"$changed_paths"; then
  echo "noticing=true" >> "$GITHUB_OUTPUT"
else
  echo "noticing=false" >> "$GITHUB_OUTPUT"
fi
