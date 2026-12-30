#!/bin/sh
set -eu

# Use the published npm executable unless a compiled build is selected.
bun=$(command -v bun)
cd "$(dirname "$0")/.."
omp=$(realpath "${OMP_CONTRACT_BINARY:-node_modules/.bin/omp}")
scratch=$(mktemp -d /tmp/omp-auto-contract.XXXXXXXX)
trap 'rm -rf -- "$scratch"' EXIT
mkdir "$scratch/home"
cc -Wall -Wextra -Werror -O2 test/fixtures/no-network.c -o "$scratch/no-network"

isolated() {
  /usr/bin/env -i HOME="$scratch/home" PI_CODING_AGENT_DIR="$scratch/home/agent" PATH="$(dirname "$bun"):/usr/bin:/bin" \
    TERM=dumb OMP_CONTRACT_BINARY="$omp" "$scratch/no-network" "$@"
}

bun_version=$(isolated "$bun" --version)
omp_version=$(isolated "$omp" --version)
sdk_version=$(isolated "$bun" -e 'import { VERSION } from "@oh-my-pi/pi-utils/dirs"; console.log(VERSION)')
printf 'Bun %s · SDK %s · CLI %s\n' "$bun_version" "$sdk_version" "$omp_version"
if [ "$bun_version" != 1.5.0 ] || { [ "$omp_version" != "omp/$sdk_version" ] && [ "$omp_version" != "$sdk_version" ]; }; then
  echo 'The contract requires Bun 1.5.0 and matching OMP SDK and CLI versions.' >&2
  exit 2
fi

isolated "$bun" run check
isolated "$bun" test ./test/integration/catalog.test.ts ./test/integration/provider.test.ts ./test/integration/lifecycle.test.ts ./test/integration/launcher.test.ts
isolated "$bun" test ./test/integration/policy.test.ts ./test/integration/decision.test.ts ./test/integration/ranking.test.ts ./test/integration/quota.test.ts ./test/integration/router.test.ts ./test/integration/session-routing.test.ts ./test/integration/judge.test.ts ./test/integration/wire.test.ts ./test/integration/evaluation.test.ts ./test/integration/observations.test.ts ./test/integration/outcomes.test.ts
isolated "$bun" test ./test/e2e/adaptive.test.ts ./test/e2e/recovery.test.ts
isolated "$bun" run bench/run.ts --mode replay --seed 42 --runs 3
isolated "$bun" run bench/compare.ts --mode replay --input bench/fixtures/sessions.jsonl --seed 42
if [ "${OMP_AUTO_INSPECT:-}" = 1 ]; then
  isolated "$bun" run bench/inspect.ts
fi
