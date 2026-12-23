# Access and security

English | [Português](security.pt-BR.md)

The Web UI controls an agent that can read files, run tools, and use the credentials available to its host process. Treat access to that UI as access to the agent's operating environment, not as a read-only dashboard.

## Local access

The Web profile binds to `127.0.0.1:3080` by default. Keep that loopback binding for personal use, and do not forward its port from a router to an untrusted network. Other processes and users on the same host can still reach loopback, so the harness also requires access from each browser.

The [HTTP server](../../../packages/host/webserver/README.md#known-limitations-and-deferred-work) provides no TLS, user accounts, or origin policy, so the Web profile listens only on loopback. `--host 0.0.0.0` is refused, and a configuration file that binds `0.0.0.0` fails at startup unless the server runs the authenticated composition with a web identity provider. A workspace selection or an approval dialog does not authenticate a browser client.

### The access link

Each time the Web profile starts, it prints an access link, such as `http://127.0.0.1:3080/#access=<code>`, and opens that link in your browser. The code gives access to one browser, once. That browser then keeps access across reloads, new tabs, and its own restarts until `arx` stops; a new start needs a new link.

A browser without access sees a page that asks for the link. Paste the link there, or choose **Show a link in the terminal** to print a new one where `arx` is running. The agent cannot give you the link, and you should not paste it into a conversation.

The terminal reports each browser that receives access. If it reports one that you did not open, or the page says that a link you never used was already used, restart `arx`: that ends all access.

- Treat an unused link as a password. When you redirect the output of `arx` to a file, protect that file for as long as `arx` runs: it receives each new link too.
- Allow cookies and site data for the address. The browser needs both to keep access.
- After you restart `arx`, a tab that was already open asks for the new link and keeps its content.
- Access protects against other programs and accounts that can only reach the port. It does not isolate programs that run as you and can read your browser profile, so run the harness under an operating-system account you trust.

## Remote access through SSH

For a personal remote host, keep the harness listening on loopback and use an authenticated SSH tunnel instead of exposing the Web port. Start the harness on the remote host with `arx web --no-open`, then run this command on your own machine, replacing `user@host` with your SSH destination:

```sh
ssh -N -L 127.0.0.1:13080:127.0.0.1:3080 user@host
```

Open `http://127.0.0.1:13080` locally and paste the access link that the remote terminal printed. The page uses only the code, so the port in the link does not have to match the tunnel. The tunnel's local listener is also loopback-only; close the SSH process when access is no longer needed. If the remote harness uses another port, replace the final `3080` with that port.

On a host with no desktop session to open a browser, the **Native product accounts** card on the Models page lists device-code sign-in before browser sign-in for Codex — Claude Code offers only browser sign-in — and shows a notice; device-code sign-in needs no forwarded port. The **OpenAI Codex chat models** card does not reorder: its flow asks which login method to use, browser or device code, and shows a notice recommending the device code; its browser method already offers its own paste field for the code or the return address. Either card's browser sign-in still works on such a host: after signing in, your browser is redirected to a localhost address that does not load on your computer. Copy that page's full address from the address bar — including everything after `?` — and paste it into the return-address field the sign-in card shows.

Forwarding the callback port also works, as an alternative to pasting. The Codex tool serves its browser callback at `http://localhost:1455/auth/callback`, and moves to `http://localhost:1457/auth/callback` when port 1455 is already taken on the remote host, so a tunnel that forwards the callback should include both ports:

```sh
ssh -N -L 127.0.0.1:13080:127.0.0.1:3080 -L 1455:127.0.0.1:1455 -L 1457:127.0.0.1:1457 user@host
```

These forwards name no local address, so each listens on every loopback address that `localhost` can resolve to in your browser. The Claude Code sign-in, which takes a pasted code, needs no forwarded port either.

## Network deployment requirements

A deployment that cannot use a tunnel needs a separately operated access layer. Before making it reachable by other machines:

- Require authenticated, authorized access to every HTTP route and upgraded connection, not just the HTML page.
- Terminate TLS and enforce the intended browser-origin policy in that access layer.
- Run the access layer on the same host and forward to `127.0.0.1`. The backend listens only on loopback, and protecting one public URL does not protect a second direct route to the backend.
- Forward a `Host` that `--trusted-host` declares, normally the client's original `Host`, never the loopback address. The configuration and host-control methods (settings, credentials, authorization and native accounts, agent presets, model discovery, and the host dialogs and exit) accept only requests whose `Host` is loopback. A proxy that rewrites it, as nginx does by default for `proxy_pass http://127.0.0.1:3080` by sending `Host: 127.0.0.1:3080`, opens those methods to every client the access layer admits.
- Forward cookies, the `x-arx-access` header, and the `Sec-WebSocket-Protocol` header unchanged. The harness still requires [access](#the-access-link) from each browser, and that access identifies the running harness, not a person.
- Verify unauthenticated requests and disallowed origins are rejected, including WebSocket upgrades, downloads, and API requests.
- Use a dedicated operating-system identity and separate state and credentials for users who must not share authority. The shared Web process is not a multi-tenant isolation boundary.

These controls are deployment responsibilities, not features enabled by a harness setting. Do not expose the raw server until they have been configured and tested.

## Tool permissions and credentials

Choose the narrowest filesystem policy that permits the task, review requested permission changes, and install only trusted plugins and presets. [Sandbox modes](../../../packages/sandbox/sandbox/README.md#known-limitations-and-deferred-work) describe file effects; they do not promise network isolation or credential isolation. Use an independently isolated environment when those restrictions are required.

In the read-only and workspace-write modes, the `workflow`, `ralph`, and `run_code` tools run a script in a program of its own, under the same barrier as a shell command. The script does not run when the barrier is unavailable. Under the barrier, relative paths in a script start at the project folder, and programs that the script leaves running stop with it, except those that detach into a session of their own. The barrier prevents changes to files that the mode does not permit. It does not prevent a command or a script from reading your files or using the network. On Windows the barrier is partial. Under full access there is no barrier, and a script can do everything the harness can do.

Plugin code that the model writes and starts with `cordis_run` is different. Its server part runs inside the harness program, its interface part runs in the harness page with your own controls, and no barrier limits either. In the read-only and workspace-write modes, each `cordis_run` asks for your approval first, and the code does not run when you refuse or when nobody can answer, for example in a headless run. Your approval gives that code full access to your computer: it can read, change, and delete any of your files and start programs. Starting a plugin yourself from the Cordis panel gives it the same access, without another question. Under full access the model starts server code without asking you. A plugin that was started, or that was waiting for your approval, before you changed to a stricter mode keeps this access until it stops.

The file editor of Minimal mode, `str_replace_editor`, follows the same modes as the shell.

Store credentials through the configured credential provider rather than in prompts or repository files. Protect the harness home directory and backups with operating-system access controls. Secret fields being hidden in settings responses does not prevent a trusted plugin or an authorized tool from using credentials available to the process.
