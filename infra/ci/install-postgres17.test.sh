#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "$0")/../.." && pwd)
temporary=$(mktemp -d)
trap 'rm -rf "$temporary"' EXIT
mkdir -p "$temporary/bin" "$temporary/apt" "$temporary/etc/postgresql-common" "$temporary/runner"
export PATH="$temporary/bin:$PATH"
export RUNNER_TEMP="$temporary/runner"
export POSTGRES_APT_REPO_SETUP="$temporary/apt/setup-repository"
export POSTGRES_APT_SOURCES_DIR="$temporary/apt/sources.list.d"
mkdir "$POSTGRES_APT_SOURCES_DIR"
printf 'URIs: mirror+file:/etc/apt/apt-mirrors.txt\nSigned-By: /ubuntu-key.gpg\n' > "$temporary/ubuntu.sources"
printf 'URIs: https://packages.microsoft.com/ubuntu/26.04/prod\n' > "$temporary/unrelated.sources"
cp "$temporary/ubuntu.sources" "$POSTGRES_APT_SOURCES_DIR/ubuntu.sources"
cp "$temporary/unrelated.sources" "$POSTGRES_APT_SOURCES_DIR/microsoft.sources"
export POSTGRES_COMMON_CONFIG_PATH="$temporary/etc/postgresql-common/createcluster.conf"
export POSTGRES_POLICY_RC_D_PATH="$temporary/etc/policy-rc.d"
export POSTGRES17_BIN_DIR="$temporary/pgbin"
export INSTALL_LOG="$temporary/install.log"

cat > "$temporary/apt/setup-repository" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
printf 'repo %s\n' "$*" >> "$INSTALL_LOG"
if [[ ${FAKE_MISSING_PGDG:-false} == true ]]; then exit 0; fi
printf 'URIs: https://apt.postgresql.org/pub/repos/apt\nSigned-By: /pgdg-key.gpg\n' > "$POSTGRES_APT_SOURCES_DIR/pgdg.sources"
# Match the helper's internal update before the installer runs apt-get itself.
FAKE_INTERNAL_UPDATE=true apt-get update
SH
cat > "$temporary/bin/sudo" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
case ${1:-} in
  test|cp|rm|install)
    exec "$@"
    ;;
  tee)
    shift
    if [[ ${FAKE_TEE_APPEND_FAIL:-false} == true && ${1:-} == -a ]]; then
      cat >/dev/null
      exit 8
    fi
    exec /usr/bin/tee "$@"
    ;;
  env)
    shift
    exec env "$@"
    ;;
  *) exec "$@" ;;
esac
SH
cat > "$temporary/bin/apt-get" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
printf 'apt-get %s\n' "$*" >> "$INSTALL_LOG"
# Unscoped updates hit the runner's unrelated, unavailable third-party feed.
if [[ -z ${APT_CONFIG:-} ]]; then
  echo '403 Forbidden from packages.microsoft.com' >&2
  exit 100
fi
scope=$(dirname "$APT_CONFIG")
[[ $scope == "$RUNNER_TEMP"/assistant-postgresql-apt.* ]]
grep -Fx "Dir::Etc::sourcelist \"$POSTGRES_APT_SOURCES_DIR/pgdg.sources\";" "$APT_CONFIG" >/dev/null
grep -Fx "Dir::Etc::sourceparts \"$scope/sources.list.d\";" "$APT_CONFIG" >/dev/null
grep -Fx 'APT::Update::Error-Mode "any";' "$APT_CONFIG" >/dev/null
grep -Fx 'APT::Get::List-Cleanup "false";' "$APT_CONFIG" >/dev/null
[[ $(wc -l < "$APT_CONFIG") -eq 4 ]]
parts=("$scope/sources.list.d"/*)
[[ ${#parts[@]} -eq 1 && ${parts[0]} == "$scope/sources.list.d/ubuntu.sources" ]]
cmp "$POSTGRES_APT_SOURCES_DIR/ubuntu.sources" "${parts[0]}"
grep -Fx 'Signed-By: /pgdg-key.gpg' "$POSTGRES_APT_SOURCES_DIR/pgdg.sources" >/dev/null
if [[ $1 == update ]]; then
  if [[ ${FAKE_INTERNAL_UPDATE:-false} == true ]]; then
    [[ ${FAKE_SETUP_FAIL:-false} != true ]] || exit 100
  else
    [[ ${FAKE_UPDATE_FAIL:-false} != true ]] || exit 100
  fi
elif [[ $1 == install ]]; then
  [[ $DEBIAN_FRONTEND == noninteractive ]]
  grep -F 'create_main_cluster = false' "$POSTGRES_COMMON_CONFIG_PATH" >/dev/null
  grep -F 'exit 101' "$POSTGRES_POLICY_RC_D_PATH" >/dev/null
  mkdir -p "$POSTGRES17_BIN_DIR"
  cat > "$POSTGRES17_BIN_DIR/postgres" <<'POSTGRES'
#!/usr/bin/env bash
echo 'postgres (PostgreSQL) 17.5'
POSTGRES
  for binary in initdb pg_ctl psql; do
    cat > "$POSTGRES17_BIN_DIR/$binary" <<'BIN'
#!/usr/bin/env bash
exit 0
BIN
  done
  chmod +x "$POSTGRES17_BIN_DIR"/*
  [[ ${FAKE_APT_FAIL:-false} != true ]] || exit 9
fi
SH
chmod +x "$temporary/apt/setup-repository" "$temporary/bin/sudo" "$temporary/bin/apt-get"

printf 'existing-setting = true\n' > "$POSTGRES_COMMON_CONFIG_PATH"
printf '#!/bin/sh\nexit 0\n' > "$POSTGRES_POLICY_RC_D_PATH"
chmod 751 "$POSTGRES_POLICY_RC_D_PATH"
bash "$root/infra/ci/install-postgres17.sh" > "$temporary/success.log"
grep -F 'existing-setting = true' "$POSTGRES_COMMON_CONFIG_PATH" >/dev/null
grep -F 'repo -y' "$INSTALL_LOG" >/dev/null
grep -F 'install -y -q postgresql-17 postgresql-17-pgvector' "$INSTALL_LOG" >/dev/null
! grep -F 'create_main_cluster = false' "$POSTGRES_COMMON_CONFIG_PATH" >/dev/null
grep -F 'exit 0' "$POSTGRES_POLICY_RC_D_PATH" >/dev/null
python3 - "$POSTGRES_POLICY_RC_D_PATH" <<'PYMODE'
import os, sys
assert os.stat(sys.argv[1]).st_mode & 0o777 == 0o751
PYMODE
[[ ! -e $RUNNER_TEMP/assistant-postgresql-createcluster.conf ]]

grep -Fx 'apt-get update' "$INSTALL_LOG" >/dev/null
grep -Fx 'apt-get update -q' "$INSTALL_LOG" >/dev/null
assert_clean() {
  cmp "$temporary/ubuntu.sources" "$POSTGRES_APT_SOURCES_DIR/ubuntu.sources"
  cmp "$temporary/unrelated.sources" "$POSTGRES_APT_SOURCES_DIR/microsoft.sources"
  [[ -z $(find "$RUNNER_TEMP" -mindepth 1 -print -quit) ]]
}
assert_clean

# A missing source or a failure in either update must stop before installation.
for fault in FAKE_SETUP_FAIL FAKE_UPDATE_FAIL FAKE_MISSING_PGDG; do
  rm -f "$POSTGRES_APT_SOURCES_DIR/pgdg.sources"
  : > "$INSTALL_LOG"
  if env "$fault=true" bash "$root/infra/ci/install-postgres17.sh" > "$temporary/$fault.log" 2>&1; then
    echo "Unexpected bootstrap success with $fault" >&2
    exit 1
  fi
  if grep -F 'apt-get install' "$INSTALL_LOG"; then exit 1; fi
  grep -Fx 'existing-setting = true' "$POSTGRES_COMMON_CONFIG_PATH" >/dev/null
  grep -Fx 'exit 0' "$POSTGRES_POLICY_RC_D_PATH" >/dev/null
  assert_clean
done

# A failed package install still restores the original host cluster policy.
if FAKE_APT_FAIL=true bash "$root/infra/ci/install-postgres17.sh" > "$temporary/failure.log" 2>&1; then
  echo 'failed package installation unexpectedly succeeded' >&2
  exit 1
fi
grep -F 'existing-setting = true' "$POSTGRES_COMMON_CONFIG_PATH" >/dev/null
! grep -F 'create_main_cluster = false' "$POSTGRES_COMMON_CONFIG_PATH" >/dev/null
grep -F 'exit 0' "$POSTGRES_POLICY_RC_D_PATH" >/dev/null

# If appending the cluster policy fails before policy-rc.d is touched, the
# original policy remains in place instead of being removed by the EXIT trap.
if FAKE_TEE_APPEND_FAIL=true bash "$root/infra/ci/install-postgres17.sh" > "$temporary/append-failure.log" 2>&1; then
  echo 'failed config append unexpectedly succeeded' >&2
  exit 1
fi
grep -F 'existing-setting = true' "$POSTGRES_COMMON_CONFIG_PATH" >/dev/null
grep -F 'exit 0' "$POSTGRES_POLICY_RC_D_PATH" >/dev/null

# An absent config is removed again after success rather than left as a global
# runner setting that could affect later jobs.
rm -f "$POSTGRES_COMMON_CONFIG_PATH" "$POSTGRES_POLICY_RC_D_PATH"
bash "$root/infra/ci/install-postgres17.sh" > "$temporary/absent.log"
[[ ! -e $POSTGRES_COMMON_CONFIG_PATH ]]
[[ ! -e $POSTGRES_POLICY_RC_D_PATH ]]

assert_clean
echo 'PostgreSQL 17 package bootstrap tests passed'
