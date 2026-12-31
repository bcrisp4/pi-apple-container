# Security policy

## Report a vulnerability

To keep details confidential while a fix is in progress, use [private vulnerability reporting](https://github.com/bcrisp4/pi-apple-container/security/advisories/new) on GitHub.

Include the version, reproduction steps, and security impact. You will receive a reply within 7 days.

## Supported versions

Security fixes land on `main` and ship in the next release. Use the latest release or, before the first release, the latest commit on `main`. Include the tag or commit ID and Pi version in reports.

## Verify a release

The Image workflow signs [build provenance](https://docs.github.com/en/actions/how-tos/secure-your-work/use-artifact-attestations/use-artifact-attestations) for the pushed image digest and the extension archive. The archive has a Sigstore bundle attached to the release. GitHub's automatic source downloads are separate.

Use the [GitHub CLI](https://cli.github.com/manual/gh_attestation_verify) with the release version and the image digest from its notes. Sign in to GitHub and GHCR first. Run in a clean directory.

```sh
repo=bcrisp4/pi-apple-container
version=0.1.0
digest=sha256:REPLACE_WITH_RELEASE_DIGEST
workflow="$repo/.github/workflows/image.yml"
gh release download "v$version" --repo "$repo" --pattern '*.tgz' --pattern 'provenance.sigstore.json'
gh attestation verify "pi-apple-container-$version.tgz" --repo "$repo" \
  --signer-workflow "$workflow" --source-ref "refs/tags/v$version" --bundle provenance.sigstore.json
gh attestation verify "oci://ghcr.io/$repo@$digest" --repo "$repo" \
  --signer-workflow "$workflow" --source-ref "refs/tags/v$version" --bundle-from-oci
```

Use `--sandbox-image "ghcr.io/$repo@$digest"` to run the verified image. Pi's Git installation and automatic image pulls do not perform these checks.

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
