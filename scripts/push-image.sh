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
while IFS= read -r tag; do
  if [ -n "$tag" ]; then
    docker push "$tag"
  fi
done <<< "$TAGS"
