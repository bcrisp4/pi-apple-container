#!/usr/bin/env bash
set -euo pipefail

if [[ $GITHUB_REF == refs/tags/* ]]; then
  if [[ $GITHUB_EVENT_NAME != push ]]; then
    echo "Only a tag push can publish a versioned image" >&2
    exit 1
  fi

  # Only an explicit null release on a visible repository permits first publication.
  response=$(gh api graphql -f owner="${GITHUB_REPOSITORY%/*}" -f name="${GITHUB_REPOSITORY#*/}" \
    -f tag="$GITHUB_REF_NAME" -F query=@- <<'GRAPHQL'
query($owner: String!, $name: String!, $tag: String!) {
  repository(owner: $owner, name: $name) { release(tagName: $tag) { id } }
}
GRAPHQL
  )
  if ! jq -se 'length == 1 and (.[0] | .errors == null and .data.repository == {"release": null})' \
    <<< "$response" >/dev/null; then
    echo "Cannot confirm that release $GITHUB_REF_NAME is unpublished" >&2
    exit 1
  fi
fi

# Push the exact local image tags that Trivy scanned; do not rebuild here.
digest=
while IFS= read -r tag; do
  [[ -n "$tag" ]] || continue
  docker push "$tag" | tee "$RUNNER_TEMP/push.log"
  pushed=$(awk '$2 == "digest:" { print $3 }' "$RUNNER_TEMP/push.log")
  if [[ ! "$pushed" =~ ^sha256:[0-9a-f]{64}$ || ( -n "$digest" && "$digest" != "$pushed" ) ]]; then
    echo "::error::Missing or inconsistent registry digest for $tag"
    exit 1
  fi
  digest=$pushed
done <<< "$TAGS"
test -n "$digest"
echo "digest=$digest" >> "$GITHUB_OUTPUT"
