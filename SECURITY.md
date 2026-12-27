# Security Policy

## Supported versions

Security fixes target the current 3.x line of `opencode-ipynb`. The 0.1.x line was the V1 OpenCode package and is not supported for OpenCode 2; older 2.x releases are superseded by the latest 3.x release.

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub Security Advisories using the **Report a vulnerability** button on the repository Security tab:

https://github.com/Restodecoca/opencode-ipynb/security/advisories/new

Do not open a public issue for a suspected security vulnerability. Include:

- the `opencode-ipynb` version and OpenCode version;
- operating system, Bun version, Python version, and pyright version when relevant;
- a minimal reproduction and the expected versus observed behavior;
- the impact and which documented boundary or permission you believe was crossed;
- sanitized `ipynb_doctor` output when useful.

Redact secrets before sharing: never include Jupyter connection files, server tokens, environment variables, or private notebook contents. We will acknowledge the report, investigate, coordinate a fix and disclosure timeline with you, and credit reporters unless you prefer otherwise.

## In scope

- bypassing permission prompts or path/worktree confinement;
- symlink, hard-link, or race conditions that cause reads or writes outside the approved path, including temporary files, sidecars, leases, and export output;
- leaking Jupyter Server tokens, connection-file secrets, or kernel session identifiers;
- process-containment failures beyond the boundaries documented in `docs/assurance.md`;
- integrity or provenance issues in the published package or release workflow.

## Out of scope

- code execution requested through `ipynb_run`, `ipynb_eval`, or a kernel the user explicitly attached;
- vulnerabilities in the OpenCode host, Jupyter Server, Python, pyright, or other third-party dependencies, unless the plugin exposes them unexpectedly;
- inaccurate static diagnostics, missing optional dependencies, or behavior explicitly enabled by `allowOutsideWorktree: true`;
- resource exhaustion inside the documented notebook size, timeout, and marker limits.
