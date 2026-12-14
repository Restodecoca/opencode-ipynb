#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
repo="${GITHUB_REPOSITORY:-$(git -C "$root" remote get-url origin | sed -E 's#^(git@github.com:|ssh://git@github.com/|https?://github.com/)##; s#\.git$##')}"
branch="${1:-main}"

if ! command -v gh >/dev/null 2>&1; then
  echo "configure-branch-protection: GitHub CLI (gh) is required" >&2
  exit 1
fi

gh api --method PUT "repos/$repo/branches/$branch/protection" \
  --input "$root/.github/branch-protection.json" >/dev/null
echo "branch protection updated: $repo $branch"
