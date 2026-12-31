#!/usr/bin/env bash
set -euo pipefail

# Exercise the publishing script without registry access or GitHub credentials.
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export RUNNER_TEMP="$tmp" GITHUB_OUTPUT="$tmp/outputs"
export PATH="$tmp:$PATH" PUSH_LOG="$tmp/pushed"
cat > "$tmp/docker" <<'EOF'
#!/usr/bin/env bash
echo "$*" >> "$PUSH_LOG"
printf 'image: digest: sha256:%064d size: 10\n' 1
EOF
cat > "$tmp/gh" <<'EOF'
#!/usr/bin/env bash
echo "$RESPONSE"
exit "${LOOKUP_STATUS:-0}"
EOF
chmod +x "$tmp/docker" "$tmp/gh"

export GITHUB_REPOSITORY=example/project GITHUB_REF_NAME=v1.2.3 GITHUB_EVENT_NAME=push
export GITHUB_REF="refs/tags/$GITHUB_REF_NAME" TAGS=$'example/image:v1.2.3\nexample/image:1.2'
missing='{"data":{"repository":{"release":null}}}'

expect_blocked() {
  if bash scripts/push-image.sh > "$tmp/output" 2>&1 || [[ -s "$PUSH_LOG" ]]; then
    echo "Unexpected publication for $1" >&2
    cat "$tmp/output" >&2
    exit 1
  fi
}

RESPONSE='{"data":{"repository":{"release":{"id":"published"}}}}' expect_blocked "existing release"
RESPONSE="$missing" LOOKUP_STATUS=1 expect_blocked "failed lookup"
RESPONSE='' expect_blocked "empty response"
RESPONSE="{} $missing" expect_blocked "ambiguous response"
RESPONSE='{"data":{"repository":null}}' expect_blocked "missing repository"
RESPONSE='{"data":{"repository":{}}}' expect_blocked "missing release field"
RESPONSE='{"errors":[{"message":"forbidden"}],"data":{"repository":{"release":null}}}' expect_blocked "partial response"
RESPONSE="$missing" GITHUB_EVENT_NAME=workflow_dispatch expect_blocked "manual tag run"

RESPONSE="$missing" bash scripts/push-image.sh
grep -qx "digest=sha256:$(printf '%064d' 1)" "$GITHUB_OUTPUT"
diff -u <(printf 'push %s\n' example/image:v1.2.3 example/image:1.2) "$PUSH_LOG"

GITHUB_REF=refs/heads/main GITHUB_EVENT_NAME=schedule TAGS=example/image:latest bash scripts/push-image.sh
grep -qx 'push example/image:latest' "$PUSH_LOG"
