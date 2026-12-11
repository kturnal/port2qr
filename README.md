# port2qr

Expose a local web server through a temporary HTTPS Cloudflare Quick Tunnel and print a QR code you
can scan on a phone.

```text
Local server → cloudflared → temporary HTTPS URL → terminal QR code → phone
```

## Quick Start

1. In a terminal, check for Node.js 22 or newer, npm, Git, and `cloudflared`.
   See [Requirements](#requirements) for supported Node.js versions and installation help.

   ```bash
   node --version
   npm --version
   git --version
   cloudflared --version
   ```

2. Install `port2qr` from GitHub while the npm package is pending. With npm 11 or earlier, use
   this command.

   ```bash
   npm install --global github:kturnal/port2qr
   ```

   With npm 12, allow Git dependencies for this install command. See
   [npm's `allow-git` documentation](https://docs.npmjs.com/cli/v12/commands/npm-install/#allow-git).

   ```bash
   npm install --global --allow-git=all github:kturnal/port2qr
   ```

   Check the installation.

   ```bash
   port2qr --version
   ```

3. With port 3000 free, start a demo server on `127.0.0.1` and share it in one command. The demo
   uses Node's built-in HTTP module and serves a fixed line of text.

   > **Warning.** The generated URL is **public and unauthenticated**. Anyone with the link can
   > reach the server while the tunnel runs. Share only content you would publish. See
   > [Security](#security).

   ```bash
   port2qr 3000 -- node -e "require('node:http').createServer((req, res) => res.end('Hello from port2qr.')).listen(3000, '127.0.0.1')"
   ```

4. Open your phone's camera, point it at the terminal QR code, and tap the link. The page should
   show `Hello from port2qr.` Press Ctrl+C in the terminal to stop both the tunnel and the demo
   server.

## Requirements

- **Node.js 22, 24, or 26.** Runtime support follows the maintained Node.js LTS lines: each release
  line is supported until it reaches upstream end-of-life. Node.js 22 or newer is required.
- **npm and Git** for installation from GitHub. Standard Node.js installers include npm.
- **A desktop operating system:** macOS, Windows, or Linux. CI exercises the full process lifecycle
  on the current GitHub-hosted macOS, Windows, and Ubuntu runners.
- **[`cloudflared`](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/)**
  installed and on `PATH` (see below).
- An internet connection. No Cloudflare account, token, domain, or inbound firewall rule is needed.

Quick Tunnels are intended for development and testing, not production hosting.

### Install cloudflared

Follow Cloudflare's official
[downloads page](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/).
Common options are:

```bash
brew install cloudflared                      # macOS (Homebrew)
winget install --id Cloudflare.cloudflared    # Windows
```

On Linux, use Cloudflare's package repository or a release binary from the downloads page. Check
the installation with `cloudflared --version`.

### Install from a local checkout

Clone the repository and link the command locally.

```bash
git clone https://github.com/kturnal/port2qr.git
cd port2qr
npm install
npm link
```

## Use

### Tunnel a server that is already running

```bash
port2qr 3000
port2qr --port 3000
```

`port2qr` waits until `http://127.0.0.1:3000/` answers, starts the tunnel, and prints the URL and a
QR code. It never starts or stops a server it does not own: when you press Ctrl+C, only the tunnel
stops.

### Read the public URL from a script

With `--url-only`, stdout contains a single newline-terminated public URL, including any `--append`
suffix. Before the tunnel publishes a URL, stdout is empty. Progress, the public URL warning,
errors, and output from a command started after `--` go to stderr.

With a server already running on port 3000, start the tunnel in the first terminal:

```bash
port2qr 3000 --url-only > port2qr-url.txt
```

Once `port2qr-url.txt` contains the URL, use it from a second terminal in the same directory while
the tunnel is running:

```bash
curl -- "$(cat port2qr-url.txt)"
```

When finished, press Ctrl+C in the first terminal and remove the file with `rm port2qr-url.txt`.

### Start the server and tunnel it with one command

```bash
port2qr 5173 -- npm run dev
port2qr --url http://localhost:8080 -- node server.js
```

Everything after `--` is the command, passed directly to the program without a shell, so shell
syntax such as `&&`, `|`, or `$VAR` is not interpreted. If the origin already responds before the
command starts, `port2qr` stops with an error instead of starting a second server; omit the command
to tunnel the existing one.

`port2qr` owns the command: it waits for the origin to answer, then starts the tunnel, and stops the
command again when the tunnel stops. On Windows, `npm` and `npx` run through their JavaScript entry
points because Windows cannot start their `.cmd` shims without a shell; run other `.cmd` or `.bat`
tools through `npm run` or their `node` entry point.

## Options

Provide one origin using `<port>`, `--port`, or `--url`.

| Argument | Short form | Behavior and default |
| --- | --- | --- |
| `<port>` or `--port <port>` | `-p` | Use `http://127.0.0.1:<port>` as the origin. Choose a port from 1 through 65535. |
| `--url <url>` | `-u` | Use a loopback HTTP or HTTPS origin. See [origin examples](#choose-the-origin-host-header-and-timeout). |
| `--host-header <value>` | | Set the Host header for local probes and tunneled requests. Defaults to the origin's host. |
| `--no-host-header` | | Preserve the public Host header on tunneled requests. Local probes use the origin's host. |
| `--timeout <seconds>` | `-t` | Allow 1–600 seconds per startup phase. Defaults to 60 seconds. |
| `--ready-path <path>` | | Send the local readiness `GET` to this path. Defaults to `/`. |
| `--append <suffix>` | | Add a path, query, or fragment to the public URL and QR destination. Defaults to no suffix. |
| `--url-only` | | Print only the public URL to stdout. The default output includes the URL and QR code. |
| `-- <command> [args...]` | | Start a command and stop it when the tunnel stops. By default, `port2qr` uses an existing server. |
| `--help` | `-h` | Show help and exit. |
| `--version` | `-v` | Show the version and exit. |

### Choose the readiness path

`port2qr` sends a `GET` to `/` by default. If `/` returns `503` while `/healthz` returns `200`,
use `--ready-path` to probe `/healthz` instead.

```bash
port2qr 3000 --ready-path /healthz
port2qr 3000 --ready-path /healthz -- npm run dev
```

With a local command, `port2qr` uses this path both to check for an existing server before launch
and to wait for the server to become ready. HTTP responses from 200 through 499 count as ready.
Use a path starting with a single `/`, encode spaces as `%20`, and omit backslashes, dot segments,
queries, and fragments. The tunnel still routes to the configured origin, and `--append` controls
the public link and QR code separately. This command probes `/healthz` and prints only the public
`/dashboard` URL to stdout.

```bash
port2qr 3000 --ready-path /healthz --url-only --append /dashboard
```

### Open a specific page from the QR code

Use `--append` to add a suffix to the printed public URL and its QR code.

```bash
port2qr 3000 --append "?myCustomAppend"
port2qr 3000 --append "/dashboard?mode=demo#overview"
```

The first command produces a URL like `https://example.trycloudflare.com/?myCustomAppend`.
Quote the suffix because shells treat characters such as `?`, `#`, and `&` specially.

Start the suffix with `/`, `?`, or `#` and encode spaces as `%20`. The resulting suffix may be up
to 400 characters after URL encoding, including the leading `/`. The path must use forward slashes
and omit dot segments such as `.` and `..`.

### Choose the origin, Host header, and timeout

```bash
port2qr --url http://127.0.0.1:8080
port2qr --url https://localhost:8443
port2qr 8080 --host-header localhost:8080
port2qr 8080 --no-host-header
port2qr 3000 --timeout 120
```

- **Origin.** A port means `http://127.0.0.1:<port>`. With `--url`, the origin may use `http://` or
  `https://`, but it must be a loopback address (`localhost`, `127.0.0.0/8`, or `[::1]`) and must not
  contain credentials, a path, a query string, or a fragment.
- **Host header.** By default, local probes and tunneled requests use the origin's host (for
  example `127.0.0.1:8080`). Use `--host-header <value>` to send a different value for both.
  Internationalized hostnames are converted to their ASCII form. To preserve the public
  `*.trycloudflare.com` host on tunneled requests, choose `--no-host-header` and omit `--host-header`.
- **Timeout.** `--timeout` (1–600 seconds, default 60) applies separately to the `cloudflared`
  version check, the origin startup phase, and the wait for a tunnel URL. When launching a local
  command, the check for an already responding origin uses part of the origin phase's timeout.

### Local HTTPS origins

`port2qr` and `cloudflared` both verify the origin's TLS certificate, so an `https://` origin needs
a certificate that both trust; a self-signed certificate makes `port2qr` time out waiting for the
origin. With a local certificate authority such as [mkcert](https://github.com/FiloSottile/mkcert),
run `mkcert -install`, issue the certificate for `localhost`, and let Node.js trust the same
authority:

```bash
NODE_EXTRA_CA_CERTS="$(mkcert -CAROOT)/rootCA.pem" port2qr --url https://localhost:8443
```

Serving plain `http://` locally is usually simpler: visitors still reach the tunnel over HTTPS.

## Stopping, exit codes, and cleanup

Press Ctrl+C (or send `SIGTERM` or `SIGHUP`) to stop. The random `trycloudflare.com` URL stops
working when the tunnel stops.

| Situation                                                           | Exit code |
| ------------------------------------------------------------------- | --------- |
| Stopped with Ctrl+C, `SIGTERM`, or `SIGHUP`                         | `0`       |
| Invalid arguments                                                   | `1`       |
| `cloudflared` missing, or a Cloudflare configuration file conflicts | `1`       |
| The version check, origin startup, or tunnel URL times out          | `1`       |
| The owned command or `cloudflared` exits unexpectedly               | `1`       |

On every path, `port2qr` stops each process it started, including their descendants (such as the
server that `npm run dev` starts), before it exits. If one of them exits unexpectedly, the other is
stopped as well.

- **macOS and Linux:** the command and `cloudflared` run in their own process groups. `port2qr`
  sends `SIGTERM` to each group, then `SIGKILL` to anything still running after 3 seconds.
- **Windows:** each process tree is ended with `taskkill /T /F`. Windows has no catchable
  termination signal for console programs, so this stop is immediate.
- **Containers:** on Linux, `port2qr` reads `/proc` to tell exited (zombie) processes from running
  ones, so it works without an init process when `/proc` is mounted for the container's PID
  namespace, as Docker and `unshare --mount-proc` do. Otherwise, run the container with
  `docker run --init`.

Cleanup can only run while `port2qr` itself runs: if it is killed with `SIGKILL` (or ended from Task
Manager), stop the remaining processes yourself.

## Security

The generated URL is public and unauthenticated. Anyone who has it can access the local service while
`port2qr` is running, and links can be forwarded, logged, or captured from a screen or QR code.

**Do not use `port2qr` to expose:**

- admin panels, databases, or internal dashboards;
- development tools that hold secrets or credentials, such as debuggers or environment viewers;
- applications that serve real customer data or other sensitive information.

Expose only content you would be comfortable publishing, and stop `port2qr` as soon as you are done.
There is no authenticated or production-tunnel mode.

`port2qr` does not read Cloudflare credentials or configuration contents, collect telemetry, or upload
local files. See [SECURITY.md](SECURITY.md) for the exposure model and how to report a vulnerability.

### Cloudflare configuration file

Cloudflare does not support Quick Tunnels when `~/.cloudflared/config.yml` or `config.yaml` exists
(`%USERPROFILE%\.cloudflared\` on Windows), so `port2qr` stops with an explanatory error if either
file is present. It only checks that the file exists; it never reads it. Temporarily move the file,
run `port2qr`, then move it back.

## Troubleshooting

- **`cloudflared is not installed or is not on PATH`.** Install `cloudflared` (see
  [Install cloudflared](#install-cloudflared)) and open a new terminal so `PATH` is refreshed.
- **`Quick Tunnels do not support ~/.cloudflared/config.yml`.** See
  [Cloudflare configuration file](#cloudflare-configuration-file).
- **`The origin did not become ready … within 60 seconds`.** Check that the server listens on the
  same port and on a loopback address. Many servers listen on `localhost`, which can resolve to
  `::1` only; try `port2qr --url http://localhost:<port>` or `--url http://[::1]:<port>`. For slow
  builds, raise `--timeout`. For HTTPS origins, see [Local HTTPS origins](#local-https-origins).
- **`The origin is already responding`.** A server already listens on that port; drop the command
  after `--` to tunnel it, or choose another port.
- **`Cloudflare did not provide a Quick Tunnel URL`** or **`Cloudflare Tunnel exited
  unexpectedly`.** `port2qr` prints the recent `cloudflared` output below the error. Check your
  internet connection and that outbound traffic to Cloudflare is not blocked by a firewall, VPN, or
  proxy, then try again; Quick Tunnels are a free service without uptime guarantees.
- **The page loads but the app rejects the request** (for example "Invalid Host header" or a
  blocked host). Keep the default Host header, or set the one your server expects with
  `--host-header`.
- **The phone shows a Cloudflare error page.** The tunnel is up but the origin is not answering;
  check the server's own output.
- **Server-Sent Events (SSE) fail or requests receive HTTP `429`.** Quick Tunnels lack SSE support
  and allow up to 200 in-flight requests. See
  [Cloudflare's Quick Tunnel limits](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/#limitations).

## Contributing

Bug reports and pull requests are welcome. See the
[contributing guide](https://github.com/kturnal/port2qr/blob/main/CONTRIBUTING.md) for
development, testing, and release instructions.

## License

[MIT](LICENSE)
