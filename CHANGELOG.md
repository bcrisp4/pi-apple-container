# Changelog

## [0.1.0]

- Run Pi's read, write, edit, bash and user shell commands in a disposable Apple Container Linux VM.
- Share the project at `/workspace` and manage extra directories with `/sandbox`. Extra directories default to read-only.
- Select a custom image, CPU count and memory limit. Images without Bash use `/bin/sh`.
- Block tool execution when startup or cleanup fails. Check the current VM and mounts with `/sandbox status`.

Requires Apple silicon, macOS 26 or later and Apple Container. Tested with Pi 1.12.0 and Apple Container CLI 1.8.0. Writable mounts persist on the host and the VM has outbound network access.
