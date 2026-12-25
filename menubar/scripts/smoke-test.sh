#!/usr/bin/env bash
# Run the app's --status mode against a fixture registry.
#
# The fixture is the runs.json schema contract. The TypeScript side validates
# the same file, so a change that breaks one decoder fails a test on both.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
FIXTURE="$ROOT/fixtures/runs.v2.json"
# The schema version the fixture is written at, read as package.sh stamps it.
# `src/core/run-registry.fixture-keys.test.ts` holds it equal to the CLI's.
FIXTURE_VERSION="$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*\([0-9]*\).*/\1/p' "$FIXTURE" | head -1)"
if [[ -z "$FIXTURE_VERSION" ]]; then
  echo "Could not read the registry version from $FIXTURE" >&2
  exit 1
fi
BUNDLE="${BUNDLE:-}"

if [[ -n "$BUNDLE" ]]; then
  BINARY="$BUNDLE/Contents/MacOS/BuncargoBar"
else
  BINARY="$(cd "$ROOT" && swift build -c release --arch arm64 --show-bin-path)/BuncargoBar"
fi

if [[ ! -x "$BINARY" ]]; then
  echo "No BuncargoBar binary at $BINARY" >&2
  exit 1
fi

# A throwaway HOME so the app reads the fixture instead of the real registry.
FAKE_HOME="$(mktemp -d)"
trap 'rm -rf "$FAKE_HOME"' EXIT
mkdir -p "$FAKE_HOME/.buncargo"
# The fixture's pids are 1, which neither side reads as a run; this script's
# own pid stands in for them, alive for as long as the checks run.
# `src/core/run-registry.fixture-keys.test.ts` does the same with its own.
sed "s/\"pid\": 1,/\"pid\": $$,/" "$FIXTURE" > "$FAKE_HOME/.buncargo/runs.json"

OUTPUT="$(HOME="$FAKE_HOME" "$BINARY" --status)"
echo "$OUTPUT"

# The stand-in pid is alive and the run records no identity, so the fixture's
# run must survive the liveness filter and every app state must decode.
for expected in "lullu/fix-login" "platform=ready" "api=starting" "worker=reused" "jobs=failed" "tasks=db:seed,reindex" "details=2" "leases=1"; do
  if [[ "$OUTPUT" != *"$expected"* ]]; then
    echo "Expected --status output to contain '$expected'" >&2
    exit 1
  fi
done

# The fixture's second run has finished and only its containers remain. Its
# pid is alive too, so showing it would mean the app is not reading its
# `lifecycle`, a finished run back in the menu.
if [[ "$OUTPUT" == *"t3code-released"* ]]; then
  echo "Expected --status to hide the released run" >&2
  exit 1
fi

# The third run crashed and its pid now belongs to another process (the
# stand-in, alive, with another birth identity). Showing it would mean the app is
# reading the pid alone, and its Stop would take down the held containers.
if [[ "$OUTPUT" == *"t3code-crashed"* ]]; then
  echo "Expected --status to hide a run whose pid was reused" >&2
  exit 1
fi

HOME="$FAKE_HOME" "$BINARY" --selftest

# A registry from a newer CLI must fail loudly rather than read as "nothing
# running", and that message is the only thing telling the user to update the app.
sed "s/\"version\": $FIXTURE_VERSION/\"version\": 99/" "$FIXTURE" > "$FAKE_HOME/.buncargo/runs.json"
if OUTPUT="$(HOME="$FAKE_HOME" "$BINARY" --status 2>&1)"; then
  echo "Expected --status to fail on an unsupported registry version" >&2
  exit 1
fi
if [[ "$OUTPUT" != *"buncargo now writes v99"* ]]; then
  echo "Expected an unsupported-version message, got: $OUTPUT" >&2
  exit 1
fi

# The number in Info.plist is what the CLI reads to decide the app is too old,
# so a bundle whose plist disagrees with its decoder is worse than useless. The
# --status check above proves the decoder reads the fixture's version.
if [[ -n "$BUNDLE" ]]; then
  STAMPED="$(plutil -extract BuncargoRegistryVersion raw "$BUNDLE/Contents/Info.plist")"
  if [[ "$STAMPED" != "$FIXTURE_VERSION" ]]; then
    echo "Info.plist claims registry v$STAMPED, the decoder supports v$FIXTURE_VERSION" >&2
    exit 1
  fi
fi

echo "Smoke test passed"
