#!/usr/bin/env bash
set -euo pipefail
# Existing GitHub App checkout credentials update GitOps; Argo deploys the frontend assets.
readonly branch=feat/gcp-staging-20261225
readonly source_repo=origin
readonly manifest=gcp/development/frontends/deployment.yaml
if [[ "$GITHUB_REF" != refs/heads/develop ]]; then
  echo 'DEV deployment only runs for develop.' >&2
  exit 1
fi
git -C gitops rev-parse --git-dir > /dev/null
git -C gitops config user.name 'KaspaCom release pipeline'
git -C gitops config user.email 'release@kaspa.com'
for attempt in 1 2 3; do
  latest=$(git ls-remote "$source_repo" refs/heads/develop | cut -f1)
  if [[ "$latest" != "$GITHUB_SHA" ]]; then
    echo 'Skipping superseded develop revision.'
    exit 0
  fi
  git -C gitops fetch origin "$branch"
  git -C gitops checkout --detach FETCH_HEAD
  python3 scripts/ci/update-dev-frontend-image.py
  if git -C gitops diff --quiet -- "$manifest"; then
    echo 'Image unchanged; recording release ordering in GitOps.'
  fi
  git -C gitops add -- "$manifest"
  git -C gitops commit --allow-empty -m "deploy(dev-frontend-wallet): ${GITHUB_SHA}"
  latest=$(git ls-remote "$source_repo" refs/heads/develop | cut -f1)
  if [[ "$latest" != "$GITHUB_SHA" ]]; then
    echo 'Skipping superseded develop revision before push.'
    exit 0
  fi
  if git -C gitops push origin "HEAD:refs/heads/$branch"; then
    echo "wallet assets GitOps updated; DEV frontend reconciliation will roll out ${DIGEST}." >> "$GITHUB_STEP_SUMMARY"
    exit 0
  fi
  sleep "$attempt"
done
echo 'GitOps push failed after three attempts.' >&2
exit 1
