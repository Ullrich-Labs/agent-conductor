# Read-only SSH inventory

Run the standalone collector on demand with Node.js and OpenSSH. It reads a private JSON file with
one to eight hosts and up to eight absolute repository directories per host. Use an existing SSH account
and host key already trusted by OpenSSH. Keep real configuration and reports outside the checkout.

```json
{
  "hosts": [
    {
      "host": "example.invalid",
      "user": "reader",
      "repositories": ["/data/example checkout"]
    }
  ]
}
```

```sh
node scripts/ops/ssh-inventory.mjs /path/to/private-inventory.json
```

`host` takes a DNS name or IP address. `port` defaults to 22. The command uses OpenSSH's default trusted
host-key files, SSH agent and default identity files. It skips SSH config files, prompts, agent forwarding
and automatic host-key updates. Use an empty `repositories` array for a host-only sample. `dockerSocket`
defaults to `/var/run/docker.sock`. Supply an absolute socket path for an existing rootless or Docker Desktop
installation if needed.

| Probe | Result |
|---|---|
| Load | One-, five- and fifteen-minute averages from `uptime` |
| Disk | Total, used and available bytes and usage percent for the root filesystem and each configured repository's filesystem |
| Git | Each configured checkout root or bare repository's worktrees and local branches, with commit IDs |
| Checkout paths | The real path, device and inode, mount ID, mount point and root, filesystem type, and presence of submounts for each configured repository and listed worktree |
| Docker | ID, name and state for running and stopped containers from the target host's Unix socket |

The collector sends a fixed set of read-only commands over SSH. Configuration supplies destinations,
repository paths and a Docker socket path. Every Git invocation uses a clean environment and
skips system and global Git configuration. Git probes disable tracing, filesystem monitoring,
interactive prompts, optional locks and lazy object fetches.
Git worktree and branch fields use NUL delimiters and preserve UTF-8 names. A named branch record
with an unreadable commit ID carries a null head. The collector writes the report to stdout.

The checkout path probe uses Python 3.10 or newer and Linux mount information. Unavailable
paths are reported with only their original path. Cleanup uses ASCII paths on ext2, ext3, ext4,
XFS and tmpfs and withholds worktrees when another path might be an alias it cannot verify.
Load, disk, containers and Git results remain available when the path probe cannot run.

The collector runs the probes serially. Each SSH invocation has up to 3 seconds and a 64 KiB buffer per
output stream, with up to 12 seconds per host. The timeout bounds the local wait. A transport failure stops
further probes for that host, and the next configured host still runs. Other failures are attached to their
probe, so successful portions remain available. Probe errors use fixed status codes. The report contains
parsed values, and can include private paths, branch names, container names and hostnames.
The report records `startedAt` and `finishedAt` in UTC milliseconds so the
[cleanup proposal preview](cleanup-preview.md) can check freshness.

Exit code 0 means every probe succeeded, 1 means a report has a partial or unavailable result, and 2 means
the inputs are invalid. `missing_tool` indicates a command is absent. `invalid_repository` indicates Git
could not confirm the configured directory as a checkout root or bare repository. `ssh_failed` includes a
key verification failure, denied login or connection failure. `ssh_unavailable` indicates the local SSH
client could not start. A probe can also report `timeout`, `host_deadline`, `output_limit`,
`invalid_output`, or `command_failed`. Probes after a transport failure report `skipped`.

`npm run check` verifies inventory with a fixture SSH executable and temporary Git repositories.
Fixture coverage includes the exact SSH commands, host deadlines and partial results.
