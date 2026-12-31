# pi-apple-container

Run Pi's `read`, `write`, `edit`, `bash`, `!` and `!!` in a disposable Linux VM on Apple silicon. Pi, its session history and provider authentication stay on macOS. Each session gets its own [Apple Container](https://github.com/apple/container) VM.

Tested with Pi 1.12.0 and Apple Container CLI 1.8.0.

## Quick start

You'll need an Apple silicon Mac running macOS 26 or later, [Apple Container](https://github.com/apple/container) and [Pi](https://github.com/earendil-works/pi).

1. Start Apple Container and install the extension once.

   ```sh
   container system start
   pi install git:github.com/bcrisp4/pi-apple-container
   ```

2. Run `pi` from your project directory as usual. Apple Container downloads the Ubuntu image from GHCR on first use. The first launch can take a few minutes.

3. Try `!uname -s; pwd; whoami` in Pi. With the default image, you should see `Linux`, `/workspace` and `dev`. Run `/sandbox status` to see which directories you're sharing.

The extension loads in future Pi sessions. To remove it, run `pi remove git:github.com/bcrisp4/pi-apple-container`.

## Versioned installs

For a [published release](https://github.com/bcrisp4/pi-apple-container/releases), replace `vX.Y.Z` with its tag. Pin the extension and image separately. The default image tracks `latest` even when the extension is pinned.

```sh
pi install git:github.com/bcrisp4/pi-apple-container@vX.Y.Z
pi --sandbox-image ghcr.io/bcrisp4/pi-apple-container:vX.Y.Z
```

See the [changelog](CHANGELOG.md), [release verification instructions](SECURITY.md#verify-a-release) and [release checklist](CONTRIBUTING.md#release-checklist).

## Files and mounts

The current directory appears at `/workspace` read-write. Changes show up immediately on both sides. File tools accept relative paths, guest paths and absolute host paths under a mount. The most specific mount wins. Other absolute paths resolve inside Linux. Use guest paths in shell commands.

```sh
pi \
  --sandbox-mount "$HOME/vendor/lib,$HOME/tmp/scratch:rw" \
  --sandbox-cpus 4 --sandbox-memory 4g
```

Extra mounts work with existing directories. They default to read-only and appear under `/mnt` by basename, here `/mnt/lib` and `/mnt/scratch`. Duplicate names gain suffixes such as `-2`. Mount roots resolve symlinks on the host. The extension lists guest paths and access modes in the system prompt. Use `/sandbox status` to see the corresponding host paths.

| Flag | Default |
| --- | --- |
| `--sandbox-image` | `ghcr.io/bcrisp4/pi-apple-container:latest` |
| `--sandbox-mount` | No extras. Supply comma-separated `path[:ro\|:rw]` entries. |
| `--sandbox-cpus` | 4 |
| `--sandbox-memory` | 4g |

| Pi command | Effect |
| --- | --- |
| `/sandbox status` | Show container state, image, limits and mounts. |
| `/sandbox mount ~/vendor/lib` | Add a directory. Append `:rw` for write access. |
| `/sandbox unmount /mnt/lib` | Remove an extra mount by guest or host path. |
| `/sandbox reset` | Recreate the VM with the same mounts. |

Mount changes and resets are available between turns. Mount, unmount and reset replace the VM. Installed packages, caches and other unmounted files disappear, just as they do on normal exit. **Reset cannot undo changes to mounted files.**

## Security limits

- **The agent can change or delete files in writable mounts.** Sharing a whole home directory would expose keys, credentials and unrelated projects. The extension rejects the home directory itself as a mount. Starting Pi in a project subdirectory limits what the agent can reach.
- A change to a Git hook, build script or `.envrc` can run code later on macOS. Reviewing the diff, untracked files, hooks and ignored configuration helps catch these changes before you run them.
- The VM has unrestricted outbound network access. Even read-only mounts can expose secrets. The extension leaves host environment variables, provider credentials and the SSH agent on macOS, so authenticated Git operations usually run there.
- The default Ubuntu 26.04 image includes Go, Rust, Python, uv, Git, ripgrep and fd. The guest user has passwordless sudo. A custom image also has access to your mounts.
- Pi itself, other extensions, MCP servers and additional tools such as `grep`, `find` and `ls` can access the host.

## Troubleshooting

If Pi doesn't recognise `/sandbox status`, the extension may not have loaded. Check `pi list` and Pi's startup messages. Without the extension, Pi's built-in tools run on macOS.

Once the extension loads, its tools report sandbox errors without falling back to macOS. If `/sandbox status` shows `unknown`, check the service with `container system status`.

If startup fails and the extension cannot confirm cleanup, it blocks further commands. Restore the service and exit Pi to retry cleanup. Check `container list --all` for the reported name before starting a fresh session.

Running `container image pull ghcr.io/bcrisp4/pi-apple-container:latest` separately shows download errors and refreshes a cached image. After a forced Pi exit, `container list --all` shows any leftover VMs. You can remove a specific VM with `container rm -f <name>`.

See the [threat model](DESIGN.md#security), [security policy](SECURITY.md) and [contributor checks](CONTRIBUTING.md#tests-and-verification).
