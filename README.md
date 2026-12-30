# pi-apple-container

Run Pi's `read`, `write`, `edit`, `bash`, `!` and `!!` in a disposable Linux VM on Apple silicon. Pi, its session history and provider authentication stay on macOS. Each session gets its own [Apple Container](https://github.com/apple/container) VM.

**The agent can change or delete files in your project.** Start Pi from the smallest directory you want to share. Never start it from your home directory.

## Quick start

Use macOS 26 or later, Apple Container, [Pi](https://github.com/earendil-works/pi) (tested with 1.12.0), Node.js 22.19 or later and [just](https://github.com/casey/just).

1. Build the default image from this checkout.

   ```sh
   git clone https://github.com/bcrisp4/pi-apple-container.git ~/src/pi-apple-container
   cd ~/src/pi-apple-container
   npm ci
   container system start
   just build-image
   ```

2. From the project you want to share, load the extension explicitly.

   ```sh
   cd ~/src/my-project
   pi -e ~/src/pi-apple-container
   ```

3. Check the Sandbox footer and run `/sandbox status` before sending a prompt. Run `!uname -s; pwd; whoami` to check for `Linux`, `/workspace` and `dev`. If the command is missing or the extension failed to load, exit Pi. Ordinary Pi sessions can run tools on the host.

The default Ubuntu 26.04 image includes Go, Rust, Python, uv, Git, ripgrep and fd. The guest user has passwordless sudo. To use the published image, skip the build and add `--sandbox-image ghcr.io/bcrisp4/pi-apple-container:latest` to the Pi command.

## Files and mounts

The current directory appears at `/workspace` read-write. Changes show up immediately on both sides. File tools accept relative paths, guest paths and absolute host paths under a mount. The most specific mount wins. Other absolute paths resolve inside Linux. Use guest paths in shell commands.

```sh
pi -e ~/src/pi-apple-container \
  --sandbox-mount "$HOME/vendor/lib,$HOME/tmp/scratch:rw" \
  --sandbox-cpus 4 --sandbox-memory 4g
```

Extra directories must exist. They default to read-only and appear under `/mnt` by basename, here `/mnt/lib` and `/mnt/scratch`. Duplicate names gain suffixes such as `-2`. Mount roots resolve symlinks on the host. Check the resulting paths with `/sandbox status`.

| Flag | Default |
| --- | --- |
| `--sandbox-image` | `pi-sandbox:latest` |
| `--sandbox-mount` | No extras. Supply comma-separated `path[:ro\|:rw]` entries. |
| `--sandbox-cpus` | 4 |
| `--sandbox-memory` | 4g |

| Pi command | Effect |
| --- | --- |
| `/sandbox status` | Show container state, image, limits and mounts. |
| `/sandbox mount ~/vendor/lib` | Add a directory. Append `:rw` for write access. |
| `/sandbox unmount /mnt/lib` | Remove an extra mount by guest or host path. |
| `/sandbox reset` | Recreate the VM with the same mounts. |

Wait for the current turn to finish before changing mounts or resetting. Mount, unmount and reset replace the VM. Installed packages, caches and other unmounted files disappear, just as they do on normal exit. **Reset cannot undo changes to mounted files.**

## Security limits

- Writable mounts include hidden files. An agent can modify Git hooks, build scripts or `.envrc` so code runs later on macOS. Review the host diff, untracked files, hooks and ignored configuration before committing, building or loading the environment.
- The VM has unrestricted outbound network access. Anything readable, including secrets in the project or read-only mounts, can be sent off the machine. Keep sensitive files outside all mounts.
- The extension does not forward host environment variables, provider credentials or the SSH agent. Run authenticated Git operations on the host after review. Use trusted images only.
- Only the tools listed above are covered. Pi itself, other extensions, MCP servers and additional tools such as `grep`, `find` and `ls` can access the host. Enable only trusted components. This setup is for one developer.
- Once loaded, sandboxed tools report startup and execution failures without falling back to macOS. If startup fails, check `container system status` and rebuild a missing local image with `(cd ~/src/pi-apple-container && just build-image)`. After a forced Pi exit, use `container list --all` to identify an orphan and `container rm -f <name>` to remove only that VM.

See the [threat model](DESIGN.md#security), [security policy](SECURITY.md) and [contributor checks](CONTRIBUTING.md#tests-and-verification).
