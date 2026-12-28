# Native installation and updates

The installer supports systemd Linux and launchd macOS, each on amd64 and arm64.
The bootstrap requires `sh`, curl, base64, and OpenSSL with Ed25519 support; installed processes are
Go executables. `install.sh --url HTTPS_ORIGIN --code CODE` checks a release
signature and executable digest before executing the native installer.

`manifest.json` is a JSON envelope with base64 `payload` and `signature` fields.
The signature is Ed25519 over the exact decoded UTF-8 payload bytes. The payload
is JSON, for example:

```json
{
  "version": "0.1.0",
  "protocol": 1,
  "artifacts": {
    "linux-amd64": {
      "url": "https://mcp.example/downloads/hostherd-linux-amd64",
      "sha256": "64 lowercase hexadecimal digits"
    },
    "linux-arm64": {
      "url": "https://mcp.example/downloads/hostherd-linux-arm64",
      "sha256": "64 lowercase hexadecimal digits"
    }
  }
}
```

The publisher emits `linux-amd64`, `linux-arm64`, `darwin-amd64`, `darwin-arm64`,
`windows-amd64` and `windows-arm64`. A manifest may list a subset;
installation/update requires an artifact for the current OS/architecture and
validates all supplied artifacts. Artifact URLs must be literal unescaped HTTPS
URLs, but only their file name (`hostherd-{os}-{arch}[.exe]`) is used: the
bootstrap scripts download it from the given central's `/downloads/`, and the
updater from the directory of the manifest URL, so one signed release serves any
central address.
`release.pub` is a PKIX `PUBLIC KEY` PEM containing an Ed25519 public key. Initial
installation trusts the HTTPS origin and pins this key in the root-only config.
Subsequent updates use that stored key; downloading a different public key cannot
authorize an update. Versions use `major.minor.patch[-prerelease]`; one version
names one immutable executable. Downgrades are rejected, same-version requests
are idempotent, and protocol 1 is required.

The native CLI calls `Install(ctx, url, code, binaryPath)` or
`Update(ctx, configPath, manifestURL)`. `StartUpdate` runs the latter in a new
transient root service (systemd on Linux, launchd on macOS) so restarting the communication agent does not
terminate its updater. Files installed:

Initial installation detects the execution account from `SUDO_USER`; a direct
root invocation uses root. The native installer verifies that the account exists
before enrollment and reports its canonical name to central. The CGO-free macOS
binary resolves directory-service accounts with `dscacheutil` rather than relying
on `/etc/passwd`.

- `/etc/hostherd/config.json`: root-owned mode 0600, includes the enrollment token.
- `/opt/hostherd/releases/VERSION/hostherd`: verified, immutable binary, mode 0755.
- `/opt/hostherd/app/Hostherd.app` (macOS): the launcher app of all runners, never replaced; see below.
- `/opt/hostherd/releases/VERSION/Hostherd.app` (macOS): the same binary as an app, for the communication agent.
- `/opt/hostherd/current`: atomically replaced link used by the communication unit.
- `/var/lib/hostherd/runtime`: mode 0700, owned by the enrolled execution account.
- `hostherd-agent.service`: root communication process; independent runner units
  `hostherd-runner-VERSION.service` execute as the enrolled numeric UID/GID.

Updates start the candidate runner, verify its local health/protocol/version,
switch the config and link, then restart the communication unit. Readiness is a
root-only `agent-ready.json` next to the runtime directory containing the active
service PID, version and generation. Central connectivity is not a startup
requirement. An agent that cannot write the marker still connects, but the update
counts as failed. Failure restores the previous selection and communication service;
all runner services survive rollback so any accepted work remains attached.

`CleanupRunners` shares the update lock and stops only older generations whose
local health explicitly reports zero active executions. It removes their unit
and release binary, never the runtime state, completion records or output spool.
Failed/unreachable and newer candidate runners are retained for diagnosis.
Runner services restart after a failure (systemd `Restart=on-failure`, launchd
`KeepAlive` on unsuccessful exit); the restarted runner marks the jobs of its
generation interrupted and never reruns them. Stopping a runner ends only the
runner process (systemd `KillMode=process`, launchd `AbandonProcessGroup`), so
daemons started by commands survive retirement; explicit removal cancels running
jobs and terminals itself first. Output such daemons still write is discarded by
a `cat` process outside the runner. Runners before 0.1.8 discard it themselves;
on Linux `CleanupRunners` moves those outputs to `hostherd-drain-*.scope` units,
which end with the daemon, before it stops such a runner.

Linux runner units set `OOMPolicy=continue`, so a job killed for lack of memory
does not stop the runner and the other jobs, and `OOMScoreAdjust=-500`. Jobs start
with the ordinary score 0. An update is carried out by the installed version, so
the unit of the new runner is written by the old updater. The new agent therefore
adds missing settings when it starts (`ProtectRunners`), reloads systemd and sets
the score of the running process. Units of runners before 0.1.8 get only the OOM
policy, because their jobs would inherit the score. Unprivileged containers cannot
lower the score; the policy still applies there. Likewise a Windows runner adds the
repeating trigger to its own task (`RefreshOwnRunner`).

## Failed installations

The configuration carries `installing` from enrollment until the agent has
confirmed readiness. Running the installer again meanwhile continues with the
stored credential instead of using another code. It enrolls anew if the central
refuses that credential or another central is given. On macOS the login session
is checked before enrollment.

## Removal

`StartUninstall` (from the `agent.uninstall` RPC) starts `hostherd uninstall`
outside the communication service, as `StartUpdate` does: a systemd transient
unit, a one-shot launchd job, or on Windows a detached copy in
`%SystemRoot%\Temp` that deletes itself. `Uninstall` waits briefly for the RPC
reply, cancels running jobs and terminals through their runners, stops and
deletes the communication unit and then every runner unit, and removes the
config, runtime and install directories. Unlike `CleanupRunners`, it is an
explicit request to end work and delete the output spool.

## Restart policy

The communication service restarts after any exit that was not an explicit
stop: systemd `Restart=always` (`RestartSec=3`), launchd `KeepAlive` true
(`ThrottleInterval` 3), and Windows recovery actions with
`FailureActionsOnNonCrashFailures` (the service also reports a non-zero exit
whenever the agent ends without a stop request). A Windows runner task also has a
trigger that repeats every minute; `IgnoreNew` drops it while the runner lives.
Retiring a runner first writes `runners/VERSION/retired`, which makes a start
under way at that moment exit. `systemctl stop`,
`launchctl bootout` and a service stop still keep it stopped, so update,
rollback and removal are unchanged. Runner units restart on failure (see
above). The communication service definition names only the `current` link and
config path, so it is version independent and rollback keeps it.

Tests use real signatures and digest verification, a local Unix health socket,
temporary files and fake systemd/launchctl/curl commands. They do not change host services.

## macOS

Run `brew install openssl@3` as a regular user before the web-generated sudo
installation command. The bootstrap selects Homebrew OpenSSL at
`/opt/homebrew/opt/openssl@3/bin/openssl` or
`/usr/local/opt/openssl@3/bin/openssl`, then falls back to PATH only if neither
exists. It requires Ed25519 verification and uses OpenSSL for SHA256 too, so GNU
coreutils are not required. Installed Go processes need no Homebrew runtime.

The config, release and runtime paths above also apply to macOS. The communication
plist is `/Library/LaunchDaemons/io.hostherd.agent.plist`. Each runner is a LaunchAgent,
`~/Library/LaunchAgents/io.hostherd.runner.VERSION.plist` of the enrolled account,
loaded in that user's login session (`gui/<uid>`) so commands reach the user's
protected data and GUI services. It starts at login; without a login session an
install or update stops with an error and leaves the running runner alone. Missing
directories are created through opened handles that stay inside the home. Turn on
automatic login for a Mac that restarts unattended. The communication daemon runs as
root; runners run as the enrolled account in its home directory. A launchd
update job runs independently of both. Only the communication daemon restarts
during activation/rollback; busy runners of previous generations remain registered.

For diagnosis, use `sudo launchctl print system/io.hostherd.agent` and
`launchctl print gui/$(id -u)/io.hostherd.runner.VERSION`. Restart only communication
with `sudo launchctl kickstart -k system/io.hostherd.agent`. Do not boot out a busy
runner. Sleep can suspend connectivity and execution, and reboot does not preserve
active jobs.

### App bundle and privacy permissions

macOS records a privacy permission for a bare executable under its path and for an
app under its bundle identifier, together with the code's designated requirement.
Go's own ad hoc signature has only a hash of the build as requirement. So the agent
runs as an app (`io.hostherd.app`), and `scripts/build-release.mjs` signs every
release with one self-signed certificate: the requirement names the identifier and
that certificate, never the build.

That keeps permissions, but macOS stores the separate answer whether an app may
capture the screen without the system's window picker under the app's path. Checked on
macOS 27.2.1: the same build at another path asks again; another build at the same
path, or another version's runner started by the same app, does not. So the app that macOS holds responsible for a
job never changes at all. `/opt/hostherd/app/Hostherd.app` is the launcher, a copy of
the release that first needed it. Every runner LaunchAgent starts it with
`launch /opt/hostherd/releases/VERSION/hostherd runner ...`, and it runs that release as
its child (`launcher.go`). Generations run next to each other, each with its own
launcher process from the same file. An update, rollback or cleanup neither replaces
nor moves the launcher, so it cannot disturb a running job; uninstalling removes it.
A change to `Launch` therefore reaches new installations only.

To replace the launcher on one Mac, move `/opt/hostherd/app/Hostherd.app` elsewhere on
the same volume and restart the communication agent, which creates it again from the
selected release. Running jobs continue from the moved app, but a capture they make can
ask again. Runners started later use the new one. Delete the moved app only when no
process runs from it. Never write into the app in place. A release that must replace it
everywhere has to do the same by renaming, at the same path.

The launcher passes SIGTERM on and ends with the runner's result, so launchd stops and
restarts both as before. If only the launcher is killed, the runner finishes its jobs,
then ends within a minute and leaves its lock to the pair launchd starts.

The artifact stays one executable, so older updaters can install it. Its signature
also covers `macapp/Info.plist` and `macapp/CodeResources`, which the agent embeds and
puts around a copy of the executable. The release build fails if `CodeResources` does
not match. Changing `Info.plist` is fine; changing its identifier or the certificate
makes every Mac ask again.

The installed version carries out an update and starts the new runner through the
launcher, or directly if that fails. 0.1.11 and older always start it directly. The new
agent then moves it (`BundleRunner`): after the update lock is free and before it
connects, so no job can start, it creates the launcher if there is none, checks that
the runner is idle, rewrites its plist and reloads it. If that does not start, the bare
runner is restored. Runners of other generations are not
touched. The communication agent itself continues as the app too (`EnterApp`, an exec
that keeps its PID), so macOS sees one program; `current` still names the bare
executable that older updaters and rollback expect. `/opt/hostherd/Hostherd.app` links to
the launcher. The launcher registers itself with LaunchServices (`RefreshOwnRunner`) so that
System Settings and `tccutil` can find it by identifier.

Each generation keeps a LaunchAgent label of its own, because several run at once and
launchd cannot rename a loaded job or change its program without stopping it. macOS may
therefore still announce a background item after an update.

`scripts/check-macos-signing.sh`, also run by CI, builds two versions with a throwaway
certificate and compares their requirements. How macOS treats the app itself can only
be checked on a Mac.

The Linux-hosted suite tests macOS bootstrap artifact selection/signature checks
and launchd lifecycle commands using mocks. Cross-compilation confirms both
Mach-O architectures; actual launchd, user permissions and PTY behavior require
running the Go suite and install/update checks on a Mac.
