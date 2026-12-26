# Install the authenticated Web deployment

This guide installs control, the supervisor and the isolated workers of [`@arx-ai/arx-web-auth`](../../packages/bundle/web-auth/README.md) on one Linux machine. The package README owns the meaning of every unit, path and setting; this page gives the order and the checks. Nothing in the repository runs these steps by itself.

**Do not open the deployment to unknown users.** The model limits count requests per user, not money, and restart from zero with the supervisor. Admit only people whose use the company accepts to pay for, until each user has a spending limit.

## Prerequisites

- Linux with systemd 255 or later, cgroup v2, polkit, and a kernel with Landlock. Ubuntu 24.04 has them.
- Two host names with a certificate, one for the users and one for the administrator, and an HTTPS proxy such as nginx.
- An account and an API key of a model provider, and a Resend key with a verified sender.
- Enough memory: each worker may use 2 GiB, and `maxWorkers` must be at least the number of users expected at one time multiplied by `maxWorkspacesPerUser`.

## 1. Create the accounts and install the files

Run as root. The second copy of Node has mode 0711: a worker does not start when its user can read that file.

```sh
useradd --system --no-create-home --shell /usr/sbin/nologin arx-control
useradd --system --no-create-home --shell /usr/sbin/nologin arx-supervisor
groupadd --system arx-relay
install -D -m 0755 "$(command -v node)" /opt/arx/node/bin/node
install -D -m 0711 "$(command -v node)" /opt/arx/node/libexec/worker-node
mkdir -p /opt/arx/releases/1 && cd /opt/arx/releases/1
npm install --omit=dev @arx-ai/arx-web-auth
ln -sfn /opt/arx/releases/1 /opt/arx/current
units=/opt/arx/current/node_modules/@arx-ai/arx-web-auth/systemd
cp -r "$units"/*.service "$units"/*.socket "$units"/*.slice "$units"/arx-supervisor.service.d /etc/systemd/system/
cp "$units"/50-arx-supervisor.rules /etc/polkit-1/rules.d/
systemctl daemon-reload
```

Everything under `/opt/arx` belongs to root and is not writable for the services.

**Verify:** `systemctl cat arx-supervisor` shows the drop-in `control.conf`, and `runuser -u arx-control -- cat /opt/arx/node/libexec/worker-node` answers "Permission denied".

## 2. Write the two configurations

Create `/etc/arx` with mode 0755 and the two JSON files with mode 0600 and owner root. Type the provider and mail keys into the files on the machine. Do not send them in a chat and do not store them in a repository.

`/etc/arx/supervisor.json` follows the [supervisor configuration](../../packages/bundle/web-auth/README.md#systemd-units). Its `tls` value needs a certificate for the address in `listen`; a self-signed one is enough, and its certificate goes to `/etc/arx/supervisor-ca.pem` with mode 0644:

```sh
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 825 -subj /CN=arx-supervisor \
  -addext subjectAltName=IP:127.0.0.1 -keyout /etc/arx/supervisor.key -out /etc/arx/supervisor-ca.pem
```

Copy the certificate and the key into the `tls` value as PEM text, then delete `/etc/arx/supervisor.key`.

`/etc/arx/control.json` follows [`controlConfigSchema`](../../packages/bundle/web-auth/src/control.ts). Create the identity key with `openssl rand -base64 32`, and the credential that both files share with `openssl rand -hex 32`. The directories are `/var/lib/arx-control`, `/var/lib/arx-authority` and `/var/lib/arx/volumes`.

These values depend on each other:

| Value | Rule |
| --- | --- |
| supervisor `systemd.commandTimeoutMs` | more than twice the `TimeoutStopSec` of the worker unit (5 s) |
| control `supervisor.stopTimeoutMs` | the same as `systemd.commandTimeoutMs` |
| control `supervisor.requestTimeoutMs` | more than the supervisor's `startTimeoutMs` |
| control `supervisor.cancellationTimeoutMs` | more than `startTimeoutMs`, `stopTimeoutMs` and `probeTimeoutMs` together |
| supervisor `controlOrigin` | `http://127.0.0.1:` with control's `historyPort` |
| supervisor `maxWorkers` | at least the users at one time × `maxWorkspacesPerUser` |

Set a monthly limit for the key in the provider's console as well. It is the only limit that counts money.

**Verify:** `runuser -u arx-control -- cat /etc/arx/control.json` answers "Permission denied".

## 3. Decide about internet access

Without this step workers have no network at all. To give them a list of sites, install Squid and its files as [Internet access](../../packages/bundle/web-auth/README.md#internet-access) describes. Then copy the drop-in that opens the way, start the proxy, and set `egressSocket` in the supervisor configuration:

```sh
units=/opt/arx/current/node_modules/@arx-ai/arx-web-auth/systemd
cp -r "$units"/arx-worker@.service.d /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now arx-squid
```

To close it again, delete that directory, take `egressSocket` out, run `systemctl daemon-reload` and restart control.

A listed site can receive the content of a workspace, so keep the list short. All commands leave from the address of this machine: a site that blocks it because of one user blocks it for everyone.

**Verify:** after step 5, a command of the agent reaches a listed site and fails for another one.

## 4. Create the deployment

Write the first password of the administrator, at least 15 characters, to `/etc/arx/first-password` with mode 0600. Then create the database and the administrator, and remove the file:

```sh
systemctl start arx-control-initialize && rm /etc/arx/first-password
```

Run this once. It refuses to run while control does. When control later reports `Current identity authority required`, data is missing or older than it was: stop control, bring back the current data and do not initialize again.

**Verify:** the command ends without an error, the password file is gone, and `/var/lib/arx-control/identity/identity.sqlite` exists.

## 5. Start the services

`arx-control.service` starts the supervisor, and the supervisor starts workers. Configure the HTTPS proxy from [`nginx.conf`](../../packages/bundle/web-auth/systemd/nginx.conf) with your names, certificate and ports. Do not remove its `map` and `proxy_bind`: without them all users share one limit of login attempts, and one person can lock out everyone. For the same reason the sample does not listen on IPv6, so publish only IPv4 addresses for the two names.

```sh
systemctl enable --now arx-control
systemctl reload nginx
```

**Verify:**

1. `systemctl is-active arx-control arx-supervisor` prints `active` twice.
2. The administrator signs in on the administrator's site, must change the password, creates a user, approves the access and grants the modules `Runtime` and `Storage`.
3. The user accepts the invitation from the mail, signs in on the other site, creates a project and a workspace, and asks for the command `id; ls /var/lib/arx/volumes`. The answer names a system user for this workspace alone and one volume.
4. The user signs out during a command that takes several minutes. `systemctl list-units 'arx-worker@*'` then lists no worker.

## Operation

- **Updates** — install the new version in a new directory, change the link `current`, and run `systemctl restart arx-control`. This ends running turns. When the units changed, copy them again as in steps 1 and 3 and run `systemctl daemon-reload` before the restart.
- **Security updates** — install those of the operating system without delay, above all for the kernel, systemd, nginx and Squid. Workers run code that users and models write, and Squid reads what they send.
- **Backup** — stop the deployment, back up `/var/lib/arx-control` and `/var/lib/private/arx-worker`, and start it again. The second directory holds the files of the users; `/var/lib/arx-worker` has only links to it. Store the identity key in another place than this backup. Keep `/var/lib/arx-authority` out of it and on storage with its own redundancy, such as a mirrored disk. It records removed accounts and grants, so an older copy would bring them back, and control refuses to start with one. If it is lost, the accounts cannot be recovered.
- **Stop** — run `systemctl stop arx-control arx-supervisor arx-relay.socket`. With the relay socket open, a connection starts the supervisor again.
- **Disk** — put `/var/lib/private/arx-worker` on a file system of its own, because one workspace can fill it. After a user deletes a workspace, its files remain: remove the directory with its name there, the link in `/var/lib/arx-worker`, and the empty directory in `/var/lib/arx/volumes`.
- **Monitoring** — systemd restarts a failing service without a limit, so `systemctl --failed` does not list it. Watch that both services are `active` and that `systemctl show -p NRestarts arx-control arx-supervisor` does not grow.
- **Logs** — `journalctl -u arx-control -u arx-supervisor -u 'arx-worker@*' -u arx-squid`. A refused site shows a certificate error to the command and a `TCP_DENIED` line in the log of Squid.
- **Questions of the agent** — tell the users that the agent asks its questions as ordinary chat messages and that they answer in the chat. No question form appears, not even in plan mode. Requests for approval, such as the one for a finished plan, still appear ([details](../../packages/bundle/web-auth/README.md#known-limitations-and-deferred-work)).
- **A person leaves** — block or delete the account on the administrator's site. This ends the login and stops the workers of that user.
