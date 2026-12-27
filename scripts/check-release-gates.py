#!/usr/bin/env python3
"""Require successful GitHub Actions checks for the exact release commit."""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import sys
import urllib.error
import urllib.parse
import urllib.request

ROOT = Path(__file__).resolve().parent.parent
GITHUB_ACTIONS_APP_ID = 15368
RELEASE_ONLY_CONTEXTS = (
    "Mutation tests (TypeScript)",
    "Mutation tests (Python)",
)


def required_contexts(policy: dict) -> list[str]:
    required = policy.get("required_status_checks") or {}
    checks = required.get("checks")
    if isinstance(checks, list) and checks:
        return [
            str(check["context"])
            for check in checks
            if isinstance(check, dict) and isinstance(check.get("context"), str)
        ]
    contexts = required.get("contexts")
    return [str(context) for context in contexts] if isinstance(contexts, list) else []


def release_contexts(policy: dict) -> list[str]:
    contexts = required_contexts(policy)
    if not contexts:
        return contexts
    for context in RELEASE_ONLY_CONTEXTS:
        if context not in contexts:
            contexts.append(context)
    return contexts


def required_app_ids(policy: dict) -> dict[str, int]:
    required = policy.get("required_status_checks") or {}
    checks = required.get("checks")
    result: dict[str, int] = {}
    if not isinstance(checks, list):
        return result
    for check in checks:
        if not isinstance(check, dict):
            continue
        context = check.get("context")
        app_id = check.get("app_id")
        if (
            isinstance(context, str)
            and isinstance(app_id, int)
            and not isinstance(app_id, bool)
        ):
            result[context] = app_id
    return result


def commit_status_is_on_default(status: str) -> bool:
    return status in {"identical", "behind"}


def evaluate_gates(
    check_runs: list[dict],
    contexts: list[str],
    allowed_app_ids: list[int],
    check_app_ids: dict[str, int] | None = None,
) -> list[str]:
    if not contexts:
        return ["required_status_checks.contexts is empty"]
    allowed = set(allowed_app_ids)
    specific_app_ids = check_app_ids or {}
    failures: list[str] = []
    for context in contexts:
        required_app = specific_app_ids.get(context)
        if required_app is not None and required_app not in allowed:
            failures.append(
                f"{context}: policy app_id {required_app} is not in allowed_check_app_ids"
            )
    latest: dict[str, dict] = {}
    for check in check_runs:
        name = check.get("name")
        app_id = (check.get("app") or {}).get("id")
        if name not in contexts:
            continue
        required_app = specific_app_ids.get(name)
        if required_app is not None:
            if app_id != required_app:
                continue
        elif app_id not in allowed:
            continue
        previous = latest.get(name)
        if previous is None or (check.get("id", 0), check.get("started_at") or "") > (
            previous.get("id", 0),
            previous.get("started_at") or "",
        ):
            latest[name] = check
    for context in contexts:
        check = latest.get(context)
        if check is None:
            failures.append(f"{context}: no trusted check run")
        elif check.get("status") != "completed":
            failures.append(f"{context}: status is {check.get('status')}")
        elif check.get("conclusion") != "success":
            failures.append(f"{context}: conclusion is {check.get('conclusion')}")
    return failures


def fetch_check_runs(repo: str, sha: str, token: str) -> list[dict]:
    checks: list[dict] = []
    page = 1
    while True:
        query = urllib.parse.urlencode({"per_page": 100, "page": page})
        request = urllib.request.Request(
            f"https://api.github.com/repos/{repo}/commits/{sha}/check-runs?{query}",
            headers={
                "Accept": "application/vnd.github+json",
                "Authorization": f"Bearer {token}",
                "X-GitHub-Api-Version": "2022-11-28",
                "User-Agent": "opencode-ipynb-release-gates",
            },
        )
        with urllib.request.urlopen(request, timeout=30) as response:
            payload = json.load(response)
        batch = payload.get("check_runs", [])
        checks.extend(batch)
        if len(batch) < 100:
            return checks
        page += 1


def fetch_default_branch(repo: str, token: str) -> str:
    request = urllib.request.Request(
        f"https://api.github.com/repos/{repo}",
        headers={
            "Accept": "application/vnd.github+json",
            "Authorization": f"Bearer {token}",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "opencode-ipynb-release-gates",
        },
    )
    with urllib.request.urlopen(request, timeout=30) as response:
        payload = json.load(response)
    return str(payload["default_branch"])


def commit_is_on_default(repo: str, sha: str, token: str) -> bool:
    branch = fetch_default_branch(repo, token)
    request = urllib.request.Request(
        f"https://api.github.com/repos/{repo}/compare/{branch}...{sha}",
        headers={
            "Accept": "application/vnd.github+json",
            "Authorization": f"Bearer {token}",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "opencode-ipynb-release-gates",
        },
    )
    with urllib.request.urlopen(request, timeout=30) as response:
        payload = json.load(response)
    return commit_status_is_on_default(str(payload.get("status")))


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--repo", default=os.environ.get("GITHUB_REPOSITORY"))
    parser.add_argument("--sha", default=os.environ.get("GITHUB_SHA"))
    parser.add_argument(
        "--policy", type=Path, default=ROOT / ".github" / "branch-protection.json"
    )
    args = parser.parse_args()
    if not args.repo or not args.sha:
        parser.error("--repo and --sha (or GITHUB_REPOSITORY/GITHUB_SHA) are required")
    token = os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN")
    if not token:
        print("release-gates: GH_TOKEN or GITHUB_TOKEN is required", file=sys.stderr)
        return 2
    policy = json.loads(args.policy.read_text())
    contexts = release_contexts(policy)
    check_app_ids = required_app_ids(policy)
    raw_allowed = policy.get("allowed_check_app_ids", [GITHUB_ACTIONS_APP_ID])
    allowed_app_ids = (
        [
            entry
            for entry in raw_allowed
            if isinstance(entry, int) and not isinstance(entry, bool)
        ]
        if isinstance(raw_allowed, list)
        else []
    )
    try:
        checks = fetch_check_runs(args.repo, args.sha, token)
    except (OSError, urllib.error.URLError, json.JSONDecodeError) as error:
        print(
            f"release-gates: cannot read checks for {args.repo}@{args.sha}: {error}",
            file=sys.stderr,
        )
        return 2
    failures = evaluate_gates(checks, contexts, allowed_app_ids, check_app_ids)
    if not failures:
        try:
            if not commit_is_on_default(args.repo, args.sha, token):
                failures.append("commit is not on the default branch")
        except (
            OSError,
            urllib.error.URLError,
            json.JSONDecodeError,
            KeyError,
        ) as error:
            print(
                f"release-gates: cannot compare {args.sha} with the default branch: {error}",
                file=sys.stderr,
            )
            return 2
    if failures:
        print(
            f"release-gates: {args.repo}@{args.sha} is not release-ready",
            file=sys.stderr,
        )
        for failure in failures:
            print(f"  {failure}", file=sys.stderr)
        return 1
    print(
        f"release-gates: all {len(contexts)} required checks passed for {args.repo}@{args.sha}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
