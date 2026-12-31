# Security policy

## Report a vulnerability

To keep details confidential while a fix is in progress, use [private vulnerability reporting](https://github.com/bcrisp4/pi-apple-container/security/advisories/new) on GitHub.

Include the version, reproduction steps, and security impact. You will receive a reply within 7 days.

## Supported versions

Security fixes land on `main` and ship in the next release. Use the latest release or, before the first release, the latest commit on `main`. Include the tag or commit ID and Pi version in reports.

## Scope

This extension isolates Pi built-in `read`, `write`, `edit`, `bash`, and `user_bash` (`!`) operations inside an ephemeral Apple Container Linux VM. See [DESIGN.md](DESIGN.md#security) for the full threat model.

These issues are in scope:

- Any path traversal or mount bug that lets a sandboxed tool read or modify host files outside the project directory and explicit extra mounts.
- Any leak of host environment variables, LLM provider credentials, or SSH credentials into the sandbox VM.
- Any failure mode that falls back to host execution instead of an explicit error.
- Any bypass of `user_bash` interception that executes `!` or `!!` commands on the host.

These issues are out of scope:

- Modifications inside the read-write project directory mount (such as `.git/hooks` or build scripts).
- Actions taken by the Pi host process, other Pi extensions, or MCP servers that run on the host.
- Vulnerabilities inside Apple Container, macOS `Virtualization.framework`, or upstream Linux kernels.
