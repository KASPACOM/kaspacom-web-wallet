#!/usr/bin/env bash
set -euo pipefail
# Existing GitHub App checkout credentials update GitOps; Argo deploys the frontend assets.
readonly branch=feat/gcp-staging-20261225
readonly source_repo=origin
readonly manifest=gcp/production/frontends/deployment.yaml
if [[ "$GITHUB_REF" != refs/heads/main ]]; then
  echo 'Production deployment only runs for main.' >&2
  exit 1
fi
git -C gitops rev-parse --git-dir > /dev/null
git -C gitops config user.name 'KaspaCom release pipeline'
git -C gitops config user.email 'release@kaspa.com'
for attempt in 1 2 3; do
  latest=$(git ls-remote "$source_repo" refs/heads/main | cut -f1)
  if [[ "$latest" != "$GITHUB_SHA" ]]; then
    echo 'Skipping superseded main revision.'
    exit 0
  fi
  git -C gitops fetch origin "$branch"
  git -C gitops checkout --detach FETCH_HEAD
  python3 scripts/ci/update-frontend-image.py
  if git -C gitops diff --quiet -- "$manifest"; then
    echo 'Image unchanged; recording release ordering in GitOps.'
  fi
  git -C gitops add -- "$manifest"
  git -C gitops commit --allow-empty -m "deploy(frontend-wallet): ${GITHUB_SHA}"
  latest=$(git ls-remote "$source_repo" refs/heads/main | cut -f1)
  if [[ "$latest" != "$GITHUB_SHA" ]]; then
    echo 'Skipping superseded main revision before push.'
    exit 0
  fi
  if git -C gitops push origin "HEAD:refs/heads/$branch"; then
    echo "wallet assets GitOps updated; Argo application kaspacom-prod-frontends will roll out ${DIGEST}." >> "$GITHUB_STEP_SUMMARY"
    exit 0
  fi
  sleep "$attempt"
done
echo 'GitOps push failed after three attempts.' >&2
exit 1
