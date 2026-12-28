# Operating Hostherd

[한국어](ko/operations.md)

Commands below run in the directory that holds `compose.yaml` and `.env` (for example `/opt/hostherd`).

## Updating the central server

```sh
docker compose pull
docker compose up -d
docker compose ps          # wait for "healthy"
curl -s https://hostherd.example.com/healthz
```

The web console and MCP are unavailable for a few seconds while the container is replaced. Agents reconnect on their own, and jobs and terminals that were running on target servers keep running. `docker compose pull` also updates the bundled Caddy image when it is enabled. Pin a version with `HOSTHERD_VERSION` in `.env` if you prefer to update deliberately. Database changes are applied on start; take a [backup](#backup-and-restore) first if you may want to go back to an older version.

### Going back past the version that protects stored credentials

Newer versions store OAuth tokens and sessions only as SHA-256 hashes, and encrypt webhook addresses and signing secrets with the key in `secret-key` in the data directory. The conversion runs once at start and existing connections keep working. An older image still starts on the converted database, and console logins, personal tokens, servers and jobs keep working, but:

- AI clients connected with OAuth must log in and be approved again.
- Webhook deliveries fail until you enter the address (and signing secret) again.

After you update once more, connections and webhooks entered in the meantime are converted too, and webhooks you left alone work again. Restoring the backup taken before the update avoids both. Backups made before the update still contain the old plain values, so keep them private or delete them.

## Updating agents

Each central image contains the matching signed agent release. When an agent is behind, the server list marks it, and you can update it from the server's menu (**Update agent**) or update several at once with **Update all**. The agent downloads the new binary from the central server, checks its signature against the key it was installed with, and restarts itself. Running jobs and terminals stay on the previous runner until they finish.

### macOS privacy permissions

On a Mac, commands that control other apps, take screenshots or read protected folders need permissions in **System Settings → Privacy & Security** (Accessibility, Screen & System Audio Recording, Full Disk Access and so on). macOS gives them to the program that runs the commands. From agent 0.1.9 that program is the app **Hostherd** (`io.hostherd.app`), which keeps its identity across updates, so you grant each permission once.

After updating from 0.1.8 or older, do this once:

1. Allow **Hostherd** when a command asks for a permission. If it does not ask, press **+** in the permission's list, press Command-Shift-G, enter `/opt/hostherd` and choose **Hostherd**.
2. Older versions appear as `hostherd` in lower case, one line per version. Jobs started before the update still run in the old runner and need its line, so wait until they have finished, or stop them under **Jobs** if they are only waiting for input. The agent removes an idle old runner within about a minute; `ls /opt/hostherd/releases` then no longer lists its version.
3. Then select each old `hostherd` line and remove it with **−**. Keep **Hostherd**.

If a permission is switched on but commands are still refused, remove **Hostherd** from that list, add it again as in step 1, and start a new job. To see which program runs your commands:

```sh
launchctl print "gui/$(id -u)/io.hostherd.runner.<version>" | grep 'program ='
```

From agent 0.1.12 the path should be `/opt/hostherd/app/Hostherd.app/Contents/MacOS/hostherd`, for every version. If not, the agent could not move the runner into the app. It tries again whenever it starts, as long as that runner has no running jobs.

Updates leave this app as it is, so macOS should not ask again after an update. The update to 0.1.12 itself moves the app, so allow the question whether **Hostherd** may bypass the system private window picker once more. macOS can also repeat that question from time to time by itself, and may still announce after an update that Hostherd can run in the background.

## Changing the public address

Connected agents learn a new `PUBLIC_URL` from the central server and move to it by themselves. An agent keeps its current address until the new one has served the release manifest signed with the key the agent was installed with, and has then accepted the agent's connection. Until that has happened, keep the old address working too. If the new address does not pass, for example because of a typing error, agents stay on the old one and try again later; correct `PUBLIC_URL` and restart. Agents older than 0.1.8 switch without this check, so update them first.

## Admin command line

The image contains a command line for scripts and operations bots on the Docker host. It does what the administrator can do in the web console, without the web password:

```sh
docker compose exec hostherd node apps/server/dist/admin-cli.js servers
```

With plain Docker, use `docker exec <container> node apps/server/dist/admin-cli.js …`.

| Command | What it does |
|---|---|
| `servers` | Name, ID, OS, online state, agent version and available update of every server |
| `update-agent <name or ID> [--wait [seconds]]` | Updates one agent. A name shared by several servers is an error; use the ID |
| `update-all [--wait [seconds]]` | Updates every outdated agent that is online; offline ones are listed and skipped |
| `update-status` | Agent versions, faults and the latest update request for each server |
| `api <METHOD> <path> [body]` | Calls any other administrator endpoint, for example `api GET '/api/jobs?limit=5'`. The body is JSON; `-` reads it from stdin |

- Without `--wait`, an update command succeeds when the agent has accepted the request. With `--wait` (300 seconds unless you give a number) it succeeds only once the agent has reconnected with the new version.
- `--json` prints JSON; errors are then JSON (`code`, `error`) on stderr. The exit code is 0 on success, 1 on failure and 2 for a usage error.
- Pass bodies that contain a secret through stdin (`docker exec -i … api POST /api/webhooks - < body.json`), not as an argument. Creating a token or an enrollment prints its secret once, as in the web console.
- Writes appear in the audit log (`api GET /api/audit-events`) with the actor `local-cli`.
- The first administrator is created only in the web console. Changing the password still needs the current one, and interactive terminals are not available.

The command line talks to the central server over a Unix socket, `/home/node/.hostherd/admin.sock` (`ADMIN_SOCKET`), that only the container's user can open. It is not reachable over the network or through the reverse proxy. **Anyone who can run `docker exec` on this host is therefore an administrator**; that access already included all of Hostherd's data. Do not mount the socket's directory into other containers. If the socket cannot be created, for example with a read-only root file system or another `user:`, the central server logs it and runs without the command line.

## Backup and restore

All state lives in the `hostherd-data` volume: the SQLite databases, OAuth keys, tokens, job output and pending file transfers. The simplest consistent backup stops the container for a moment:

```sh
mkdir -p -m 700 backups
docker compose stop
docker compose run --rm --no-deps --user root -v "$PWD/backups:/backup" hostherd \
  tar -czf /backup/hostherd-$(date +%Y%m%d-%H%M%S).tar.gz -C /data .
docker compose start
```

Agents reconnect after the restart, and remote jobs keep running meanwhile. Keep backups somewhere private: they contain credentials, including `secret-key`. A copy of the database without that file cannot send webhooks or use instaBox keys until you enter them again. The bundled Caddy's certificates (`hostherd-caddy-data`) need no backup; Caddy obtains them again.

To restore, stop the container, replace the volume contents, and start it again:

```sh
docker compose stop
docker compose run --rm --no-deps --user root -v "$PWD/backups:/backup" hostherd \
  sh -c 'find /data -mindepth 1 -delete && tar -xzf /backup/hostherd-YYYYMMDD-HHMMSS.tar.gz -C /data --same-owner'
docker compose start
```

Restore with the same or a newer Hostherd version than the one that made the backup.

## Data retention

| Data | Kept for |
|---|---|
| Finished jobs and their output | 30 days after they end. A job or terminal still pending, running, or unknown after 24 hours is marked result lost once its server has not been connected for 24 hours, then kept for 30 days. If the server returns and reports the job, its real state replaces the lost result. |
| MCP request log | 7 days |
| Approval history | 30 days |
| Audit events | 30 days |
| Resource metrics | raw samples 48 hours, 5-minute summaries 35 days, hourly summaries 400 days |
| Download links created by `file_download` | 1 hour after completion |

MCP requests without valid credentials are recorded one by one up to 120 per hour. The rest of that hour becomes a single record with the number of requests.

Audit events have no page in the console yet; a logged-in browser can read them at `/api/audit-events`. They cover administrator changes (`local-cli` when made with the [admin command line](#admin-command-line)), logins (`login`), failed logins summed up per minute (`login.failed`), approved OAuth connections (`oauth.approve`), rules set to always allow from an MCP client's prompt (`rules.always-allow`), and agents connecting and disconnecting, with the client address, app name and callback host where they apply. Passwords, tokens and typed usernames are not stored.

## Logins and passwords

- One address can fail 10 logins in 5 minutes; after that it has to wait. A browser that has logged in before has its own limit, so failed logins from elsewhere do not affect it.
- When many addresses fail together, further failed logins are slowed down. The correct password still works. If a new browser gets "Too many login attempts" during such a wave, try again shortly or use a browser you have logged in with before.
- **Log out** also ends that browser's OAuth session, so an app connected earlier needs a login before it gets a new authorization from that browser. Existing connections keep working.
- **Settings → Account → Change password** logs out all other browsers. Connected AI clients keep working unless you select **Also disconnect all OAuth apps and personal tokens**, which stops every AI client until you connect it again and deletes all personal tokens.

## Storage space

Job output has no size limit, so it can fill the data volume. Hostherd keeps a reserve for its databases: 512 MiB, or 5% of the volume if that is smaller. While free space is below the reserve:

- New job and terminal output is not stored. It stays on each target server and is sent automatically once space is available, so nothing is lost. Jobs keep running.
- `file_download` is refused, and a running download fails, with `STORAGE_LOW`. A download that would use up the reserve is refused as well.
- The dashboard shows a warning, webhooks subscribed to faults get one notification, and `/healthz` shows `"storage": "low"`.

Saving resumes when free space is 20% above the reserve. If a write fails for another reason, `storage` is `failing`, the log names the error code, and unsaved data is retried. `/healthz` still answers `200` with `"status": "ok"` in both cases: restarting or rolling back the container would not free space. Point your monitoring at the `storage` field.

To change the reserve, set `DISK_RESERVE_MB` in `.env` (`0` turns it off).

## Using Hostherd from an AI client

Once a client is connected (see [install.md](install.md#7-connect-an-mcp-client)), ask it in plain language, for example "check disk usage on web-prod-1" or "show me the last 50 lines of the nginx error log". The client picks the tools below. Every call runs on the target server as that server's registered OS account and appears in **Request logs**; commands also appear in **Jobs**.

| Tool | What it does |
|---|---|
| `servers_list` | Lists registered servers with their IDs, OS, run-as account, connection status and latest CPU, memory, disk and load. |
| `server_metrics` | Latest resource sample and a summary over 1 hour to 30 days. |
| `job_start` | Runs a shell command in a working directory with the account's login shell (PowerShell on Windows) and returns a job ID and the first output. Jobs keep running after the call returns and have no default time limit. |
| `jobs_list`, `job_status`, `job_output` | Lists jobs, reads a job's state, and pages through its full saved output with a cursor. |
| `job_input`, `job_cancel` | Writes to a running job's standard input (optionally closing it), or stops a job and its child processes. |
| `file_list`, `file_read`, `file_search` | Lists a directory, reads a file page by page (text, or base64 for binary files), and searches text recursively. |
| `file_write`, `file_edit`, `file_delete` | Creates or replaces a file, replaces exactly one occurrence of a text, or deletes a file or directory. |
| `image_read` | Returns a saved PNG or JPEG file as an image the AI can see, for example a screenshot taken with a headless browser through `job_start`. |
| `file_upload`, `file_download`, `file_transfer_status`, `file_transfer_cancel` | Sends a file attached in ChatGPT to a server, creates a download link (valid for 1 hour) for a server file, tracks large transfers and cancels them. |

When a call matches a **Confirm** rule (see [Command approvals](#command-approvals)), it does not run. The AI gets an `APPROVAL_REQUIRED` result with an approval link and is told to show you the link and retry the identical call after you approve. Clients that support MCP elicitation instead ask you directly with **Allow once**, **Always allow** and **Deny**. A denied call returns `APPROVAL_DENIED` and a call matching a **Block** rule returns `COMMAND_BLOCKED`; in both cases the AI is told not to retry or work around it.

## Command approvals

**Approvals** lets risky MCP calls wait for a human. Built-in rules cover deletes (`rm`, `Remove-Item`, `file_delete`, …), overwrites (redirection, `file_write` replacing a file, `sed -i`, …), disk formatting, shutdown and reboot, Docker and package removal, and more. Each rule is set to **Confirm**, **Allow** or **Block**, and you can add your own rules by command prefix or regular expression. Deletes and overwrites entirely inside an **allowed folder** run without asking.

When a call needs confirmation, the AI receives an approval link. Choose **Allow once**, **Always allow** or **Deny** in the web console (or open the link from a webhook notification), then the AI retries the same call. The request shows when something is left out: the full length of a command that is cut, the number of parts hidden because they look like secrets, the names of environment variables the command sets, and the size and SHA-256 of file content to be written. An approval expires if it is not used within 30 minutes. The **Command approval** switch at the top of the page turns all checks off and on without losing your rules.

Approvals analyze command text to catch mistakes. They are not a security boundary and can be bypassed. To actually limit what an AI can do on a server, register that server with a regular OS account.

## Webhooks

**Settings → Notifications** sends events to Slack, Discord, Telegram or any URL that accepts a JSON `POST`:

- approval requested
- server disconnected for more than 2 minutes, and reconnected
- agent fault reported, or Hostherd's own storage is low or failing
- CPU, memory or disk usage at 90% or more
- job failed

For generic webhooks you can set a signing secret; Hostherd then sends `X-Hostherd-Signature: sha256=<HMAC-SHA256 of the body>`. Use **Test** to check delivery. Addresses and signing secrets are stored encrypted and never shown again.

## Uninstalling an agent

In the web console, choose **Remove server** from the server's menu and select **Also uninstall the agent from the server**. This removes the service, runners, configuration, job records and binaries on the target, and stops its running jobs and terminals. The option needs the server to be online. If removal fails, the registration is still deleted and the console shows the manual commands.

To remove an agent by hand (for example an offline server), remove the server in the web console, stop its running jobs and terminals, and run on the target:

Linux:

```sh
sudo systemctl stop hostherd-agent.service 'hostherd-runner-*.service'
sudo rm -f /etc/systemd/system/hostherd-agent.service /etc/systemd/system/hostherd-runner-*.service /etc/systemd/system/multi-user.target.wants/hostherd-*.service
sudo systemctl daemon-reload
sudo rm -rf /etc/hostherd /var/lib/hostherd /opt/hostherd
```

macOS:

```sh
sudo launchctl bootout system/io.hostherd.agent
for f in ~/Library/LaunchAgents/io.hostherd.runner.*.plist; do launchctl bootout "gui/$(id -u)/$(basename "$f" .plist)"; done
for f in /Library/LaunchDaemons/io.hostherd.runner.*.plist; do sudo launchctl bootout "system/$(basename "$f" .plist)"; done
rm -f ~/Library/LaunchAgents/io.hostherd.runner.*.plist
sudo rm -f /Library/LaunchDaemons/io.hostherd.agent.plist /Library/LaunchDaemons/io.hostherd.runner.*.plist
sudo rm -rf /etc/hostherd /var/lib/hostherd /opt/hostherd
```

Windows (Administrator PowerShell):

```powershell
Stop-Service HostherdAgent; sc.exe delete HostherdAgent
Get-ScheduledTask -TaskPath '\Hostherd\' | ForEach-Object { Stop-ScheduledTask -InputObject $_; Unregister-ScheduledTask -InputObject $_ -Confirm:$false }
Remove-Item -Recurse -Force "$env:ProgramData\Hostherd", "$env:ProgramFiles\Hostherd"
```

A server can only be registered again after its existing agent has been removed; otherwise the installer stops with `already enrolled`. An installation that failed halfway is different: fix the reported cause and run the same command again. The installer continues with the registration it already received.

## Troubleshooting

### Central server

```sh
docker compose ps
docker compose logs --tail 200 hostherd
curl -s http://127.0.0.1:3000/healthz
```

- **Container exits with `PUBLIC_URL must use HTTPS`**: set an `https://` address in `.env`.
- **Login or saving fails with an origin error**: `PUBLIC_URL` must match the address in the browser exactly, and the proxy must pass `Host` and `X-Forwarded-Proto`.
- **Terminals or live updates do not work, agents connect and drop**: the reverse proxy is not passing WebSocket upgrades for `/agent` and `/terminal/…`, or is buffering `/api/events`. See [install.md](install.md#4-https).
- **New output is missing or downloads are refused**: `/healthz` shows `low` or `failing` for `storage`. Free space on the data volume. See [Storage space](#storage-space).
- **What happened to an agent or a webhook**: the container log has one line for each agent connect and disconnect (with close code and reason), storage failure, undelivered webhook and failed file cleanup. Repeated lines are limited to one per minute.
- **No HTTPS with the bundled Caddy**: `docker compose logs caddy` shows why the certificate was not issued. Usually the DNS record does not point at this host yet, or ports 80/443 are blocked or used by another service.

### Agent offline

The server detail page shows status and restart commands for an offline server. Run them on the target (through SSH or your provider's console if the network is down). Restarting the agent does not stop running jobs or terminals.

| OS | Status and logs | Restart |
|---|---|---|
| Linux | `sudo systemctl status hostherd-agent --no-pager`<br>`sudo journalctl -u hostherd-agent -n 50 --no-pager` | `sudo systemctl restart hostherd-agent` |
| macOS | `sudo launchctl print system/io.hostherd.agent` (state and last exit code; there is no log file) | `sudo launchctl kickstart -k system/io.hostherd.agent`, or if it was unloaded `sudo launchctl bootstrap system /Library/LaunchDaemons/io.hostherd.agent.plist` |
| Windows (Administrator PowerShell) | `Get-Service HostherdAgent` and Service Control Manager events in the System event log | `Restart-Service HostherdAgent` |

Agent files: Linux and macOS keep configuration in `/etc/hostherd`, job records in `/var/lib/hostherd` and binaries in `/opt/hostherd`. Windows keeps binaries in `C:\Program Files\Hostherd` and configuration and job records in `C:\ProgramData\Hostherd`.

On Linux and macOS a runner that fails starts again within seconds, on Windows within a minute. Jobs that were running in it are marked interrupted.

Also check that the target can reach `PUBLIC_URL` over HTTPS (`curl -sI https://hostherd.example.com/healthz`) and that its clock is correct.

## Building your own image

The official image's agents are signed with the publisher's key. To build and sign your own, create an Ed25519 key and keep it private and backed up:

```sh
openssl genpkey -algorithm ed25519 -out hostherd-signing.pem
chmod 600 hostherd-signing.pem
export AGENT_SIGNING_KEY_B64=$(base64 < hostherd-signing.pem | tr -d '\n')
```

The macOS agents need a second key with a self-signed certificate. macOS uses the certificate to recognize the next version as the same program, so [privacy permissions](#macos-privacy-permissions) survive updates. No Apple account is involved. Back this file up too: with another certificate, each Mac has to grant its permissions once more.

```sh
openssl req -x509 -newkey rsa:2048 -nodes -days 10950 -subj '/CN=Hostherd macOS agent' \
  -addext basicConstraints=critical,CA:false -addext keyUsage=critical,digitalSignature \
  -addext extendedKeyUsage=critical,codeSigning \
  -keyout hostherd-macos.key -out hostherd-macos.crt
(umask 077; cat hostherd-macos.key hostherd-macos.crt > hostherd-macos.pem)
rm hostherd-macos.key hostherd-macos.crt
export MACOS_SIGNING_KEY_B64=$(base64 < hostherd-macos.pem | tr -d '\n')
```

If you do not serve any Mac, you can leave this out and pass `--build-arg MACOS_ADHOC_SIGNING=1` instead.

```sh
docker buildx build \
  --platform linux/amd64,linux/arm64 \
  --secret id=AGENT_SIGNING_KEY_B64,env=AGENT_SIGNING_KEY_B64 \
  --secret id=MACOS_SIGNING_KEY_B64,env=MACOS_SIGNING_KEY_B64 \
  --build-arg APP_COMMIT=$(git rev-parse HEAD) \
  -t registry.example.com/hostherd:custom --push .
```

For a single-architecture image on the build machine, drop `--platform` and replace `--push` with `--load`. The build runs the type check and all tests, then compiles and signs the agents for Linux, macOS and Windows. The keys are passed as BuildKit secrets and are not stored in the image; only the public release key is published at `<PUBLIC_URL>/downloads/release.pub`.

Agents trust the public key they were installed with and only accept updates signed by it. If you switch an existing installation between the official image and your own (or change keys), installed agents will refuse updates: keep using the same key, or uninstall and reinstall the agents. Set `image:` in `compose.yaml` to your image.
