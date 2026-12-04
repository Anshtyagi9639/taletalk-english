# TaleTalk — local Windows setup, database diagnostics and network options

> **The app now uses PostgreSQL on Neon — the current guide is [NEON.md](NEON.md).** This file describes the old
> MongoDB Atlas setup (kept as history and for the one-time copy with `scripts/migrate-mongo-to-postgres.mjs`).

## 1. Run it on Windows (PowerShell)

```powershell
node -v                      # Node 22 or 24
npm ci                       # install exactly what package-lock.json says
# Make .env.local ONLY if it does not exist yet (never overwrite your real keys):
if (-not (Test-Path .env.local)) { Copy-Item .env.example .env.local }
notepad .env.local           # fill in MONGODB_URI, MONGODB_DB_NAME, BETTER_AUTH_SECRET, OpenAI/Groq keys
```

### Allow THIS computer in Atlas
Atlas only accepts connections from IP addresses in **Atlas → Security → Network Access**.

1. Find your public IP (the address Atlas sees):
   ```powershell
   Invoke-RestMethod https://api.ipify.org
   ```
   (or press **Add Current IP Address** in Atlas → Network Access).
2. Add exactly that address (it is saved as `x.x.x.x/32`). Home internet IPs often change — if the app suddenly
   cannot connect, check the IP again. Atlas can also add an entry that expires after 6 hours / 1 day / 1 week.
3. Never add `0.0.0.0/0` (that allows the whole internet).

### Check the connection (no secrets are printed)
```powershell
node scripts/db-diagnose.mjs              # settings → DNS → port 27017 → login + ping → user roles
node scripts/db-diagnose.mjs --public-ip  # also shows your public IP (asks api.ipify.org)
```
Step 5 must say the app user has **only `readWrite@Taletalk`**. If it shows `atlasAdmin`, create a dedicated user
(Atlas → Database Access → Add New Database User → Password → Built-in Role / Specific Privileges:
`readWrite` on database `Taletalk`) and put that user in `MONGODB_URI`. Keep admin users for yourself only.

### Start and test
```powershell
npm run dev                                         # http://localhost:3000
Invoke-RestMethod http://localhost:3000/api/health  # {"ok":true,"database":{"ok":true,"ms":…}}
curl.exe -i http://localhost:3000/api/health        # shows the HTTP status: 200 = OK, 503 = database down
```
`/api/health` returns only `ok`, the latency in ms and a coarse error (`unreachable`, `not_configured`, `error`)
with HTTP 200 / 503 — never connection strings, user names, hosts or stack traces.

## 2. What the database errors mean

The server log (your terminal, or **Vercel → Project → Logs**) writes lines like
`[db] ping failed: category=network_blocked (MongoServerSelectionError) … — hint: …`
with all credentials, host names and IPs removed. The same rules run in `scripts/db-diagnose.mjs`.

| category | meaning | what to check |
|---|---|---|
| `not_configured` | `MONGODB_URI` / `MONGODB_DB_NAME` missing | `.env.local` or Vercel → Environment Variables |
| `bad_uri` | the connection string cannot be read | copy it again from Atlas → Connect → Drivers; URL-encode special characters in the password |
| `dns` | the cluster name does not resolve | cluster name, cluster deleted, DNS / internet |
| `auth_failed` | Atlas refused the user / password | Atlas → Database Access; the password in `MONGODB_URI` |
| `network_blocked` | Atlas closed or refused the connection | **usually: this IP is not in Atlas → Network Access**; or a firewall / VPN blocks port 27017 |
| `timeout` | no answer at all | cluster paused (free M0 pauses after 30 days without use), port 27017 blocked, IP not allowed |
| `tls` | TLS / certificate failed | proxy, VPN or antivirus intercepting TLS |
| `proxy_config` | `MONGODB_PROXY_*` incomplete or invalid (nothing connects — never a silent direct fallback) | set all four or none; port 1-65535 |
| `proxy_unreachable` | the SOCKS5 proxy cannot be reached | VM running? `MONGODB_PROXY_HOST` / `_PORT`; the VM's ingress rule |
| `proxy_auth_failed` | the proxy refused the user / password | `MONGODB_PROXY_USERNAME` / `_PASSWORD`; the user on the VM |
| `proxy_refused` | the proxy's rules (or the app's Atlas allowlist) do not allow the destination | the allowed destinations (your 3 Atlas hosts, port 27017) |
| `proxy_tls` | TLS to the proxy failed (certificate not from your CA, wrong IP / name, expired, port not TLS) | `MONGODB_PROXY_TLS_CA`, `_SERVERNAME`, the certificate dates, stunnel's port |

With the proxy, `network_blocked` means: the proxy reached Atlas, but Atlas refused — usually **the proxy's IP is not
in Atlas Network Access**. Log lines then say `via=proxy`.

Tested: `auth_failed`, `dns`, `network_blocked` (refused port) and `timeout` with real driver errors
(`node scripts/test-db-errors.mjs --live`). Not tested live: an IP missing from Atlas Network Access
(that would need an Atlas change); its category is based on the driver's known error messages.

## 3. Vercel Hobby + restricted Atlas: the network problem

Without proxy settings **the app connects directly from Vercel Functions to Atlas** (`lib/db/mongo.ts`): Better Auth,
every page that shows your data, every Server Action and some API routes open a MongoDB connection from Vercel.
**Update (Nov 2026): the app now uses Neon PostgreSQL — see [NEON.md](NEON.md). This MongoDB / proxy guide is kept as history and for the one-time data copy.**

**Chosen solution at the time (implemented in the app): a TLS-wrapped SOCKS5 proxy on a free fixed-IP VM — see section 4.**

Vercel Functions do **not** have a fixed outbound IP on any plan by default, and Vercel's **Static IPs** feature is
only for **Pro and Enterprise** ($100/month per project + data transfer, and the IPs are shared with other Vercel
customers in the region). So on **Hobby**, Atlas Network Access cannot list "the Vercel app", and with a restricted
access list the deployed app cannot reach the database.

### Options (prices checked Nov 2026 — verify before buying)

| option | code change | monthly cost | notes |
|---|---|---|---|
| **A. Vercel Pro + Static IPs** | none | Pro plan + $100/project + transfer | copy the assigned egress IPs from Vercel → Project → Settings → Static IPs and add exactly those in Atlas. IPs are shared with other Vercel customers. |
| **B. Run the whole Next.js app on a host with a static egress IP** (e.g. Fly.io static egress IP, Railway Pro static outbound IPs, a small VPS) | none in the app (add a Dockerfile / host config) | Fly.io: egress IP about $3.60/IP/region + machine; Railway: Pro plan feature; VPS: varies | Vercel is no longer used for the app. Railway says its IPs may be shared. Render dedicated IPs are $100/month (Pro+). |
| **C. Keep Vercel Hobby + add a small "data gateway" service with a static egress IP** | medium (see list below) | gateway host + its static IP (e.g. Fly.io as in B) | the only option that keeps Vercel Hobby with a restricted Atlas list. Adds a second service to run and secure, and one extra network hop per database call. |
| D. Atlas Data API (HTTPS) | — | — | **not available**: end-of-life on 30 Sept 2025. |
| E. Vercel Secure Compute / Atlas Private Endpoint | none | Enterprise (custom) + dedicated Atlas cluster | for companies, far beyond this app. |
| F. `0.0.0.0/0` | none | free | **excluded** (anyone on the internet can try to connect; only the password protects the data). |

### Option C in detail (not implemented — for approval)

Because all user data already goes through one layer, the change in the Next.js app is small and central:

- `lib/db/scoped.ts` — the `Scoped` collection API (find / findOne / countDocuments / insertOne / insertMany /
  updateOne / updateMany / findOneAndUpdate / deleteOne / deleteMany / aggregate) would call the gateway over HTTPS
  instead of the driver. The gateway re-applies `user_id` itself and only allows our collections and safe pipeline
  stages (no `$lookup` to other collections, no `$out` / `$merge` / `$unionWith`).
- `lib/db/mongo.ts` — `getDb` / `pingDb` → gateway; indexes are created by the gateway.
- `lib/auth.ts` — Better Auth's `mongodbAdapter` → a custom Better Auth adapter that calls the gateway
  (or run Better Auth on the gateway and proxy `/api/auth/*`).
- `app/api/health/route.ts` — report the gateway's status.
- Security for the Vercel → gateway link: HTTPS only, a long shared secret with HMAC-signed, time-limited requests,
  rate limits, no admin commands. If that secret leaked, an attacker could read data through the gateway's narrow API,
  so it must be kept like `MONGODB_URI` today.
- Performance: every database call gets one extra network hop (pages make 2–10 calls; the login session is cached in
  a cookie for 5 minutes, which helps).

**Everything that touches the database today (all would go through the gateway):**

| kind | where |
|---|---|
| Login (Better Auth) | `/api/auth/*` (sign-in, sign-up, sign-out, get-session) — called by `app/login/login-form.tsx`; session check in every page and action via `lib/session.ts` |
| API routes | `/api/health`, `/api/books/search` (login check), `/api/transcribe` (login + AI rate limit), `/api/youtube/connect`, `/api/youtube/callback`, `/auth/signout` |
| Server pages (read data) | `/`, `/library`, `/library/[id]`, `/library/add`, `/library/create`, `/reader`, `/reader/[bookId]/[chapter]`, `/reader/watch`, `/reader/watch/[id]`, `/talk`, `/talk/[id]`, `/friend`, `/friend/[id]`, `/practice/phrases`, `/speak`, `/interview`, `/interview/[id]`, `/interview/bank`, `/progress`, `/progress/mistakes`, `/progress/words`, `/placement`, `/settings` |
| Server Actions | `friend/actions.ts` (10), `interview/actions.ts` (7), `library/actions.ts` (8), `library/photo-actions.ts` (3), `library/story-actions.ts` (1), `minutes-actions.ts` (1), `placement/actions.ts` (2), `practice/actions.ts` (10), `progress/actions.ts` (3), `reader/actions.ts` (7), `reader/watch/actions.ts` (9), `search-actions.ts` (1), `settings/actions.ts` (1), `settings/ai-check.ts` (1), `speak/actions.ts` (2), `talk/actions.ts` (3), `today-actions.ts` (2) |
| AI limits + usage | every AI call (`lib/ai.ts` → `ai_usage`) |
| Browser code that calls the above | 34 client components (Talk, Friend, Reader, Library, Practice, Speak, Interview, Progress, Settings, Today, Watch & Read, global search) — **no change needed in them**: they call Server Actions / routes, not the database |

Not affected: `proxy.ts` (cookie check only), the voices (Kokoro, browser speech), and OpenAI / Groq / Gutenberg /
Open Library / YouTube calls (those services do not need a fixed IP).

Sources: [Vercel Static IPs](https://vercel.com/docs/networking/static-ips) ·
[Fly.io egress IPs](https://fly.io/docs/networking/egress-ips/) ·
[Railway static outbound IPs](https://docs.railway.com/networking/static-outbound-ips) ·
[Render dedicated IPs](https://render.com/docs/dedicated-ips) ·
[Atlas Data API end-of-life](https://www.mongodb.com/docs/atlas/app-services/data-api/data-api-deprecation/)

## 4. Fixed-IP proxy: Vercel → TLS → stunnel → Dante → Atlas (implemented in the app; infrastructure is manual)

```
Vercel function ─ driver ─SOCKS5─▶ bridge (127.0.0.1, same process)
                                      │ TLS ≥1.2, proxy certificate checked against YOUR CA, optional client certificate
                                      ▼
                 free VM, reserved public IP:  stunnel (TLS port) ─▶ Dante SOCKS5 (127.0.0.1 only) ─▶ Atlas :27017
                                                                     Atlas Network Access: <reserved IP>/32 only
```
The database connection itself stays TLS-encrypted **end to end to Atlas** (normal Atlas certificate checks). The
bridge exists because the MongoDB driver speaks SOCKS5 over plain TCP only (the `socks` package has no TLS), so
without it the proxy user / password would cross the internet in clear text.

### What the app enforces (`lib/db/proxy-config.ts`, `lib/db/proxy-bridge.ts`, `lib/db/mongo.ts`)
- **On Vercel the proxy is required** (`MONGODB_PROXY_MODE=auto`, the default): no `MONGODB_PROXY_*` → the app
  refuses to connect (`category=proxy_config`, `/api/health` 503) — **never a direct fallback**.
- **On Vercel TLS to the proxy is required**: no `MONGODB_PROXY_TLS_CA` → refused.
- The proxy certificate must be signed by `MONGODB_PROXY_TLS_CA` and match `MONGODB_PROXY_TLS_SERVERNAME` (default
  `MONGODB_PROXY_HOST`; an IP works — use an `IP:` subjectAltName); expired / not-yet-valid → refused; TLS ≥ 1.2.
- Optional **mutual TLS**: `MONGODB_PROXY_TLS_CERT` + `MONGODB_PROXY_TLS_KEY` (both or none).
- The TLS values are **really parsed** (Node `crypto`) before anything connects: a broken PEM / base64, a proxy
  certificate given as the CA (no `CA:TRUE`), an **encrypted (passphrase) key**, or a certificate + key from
  **different key pairs** → `category=proxy_config`, nothing connects, the process never crashes.
  `MONGODB_PROXY_TLS_CA` may hold several CA certificates (needed for a CA rotation, see below).
- Destinations: only **this cluster's exact Atlas servers** (looked up from the `mongodb+srv` DNS record) on
  **port 27017**, sent as names; anything else (other hosts, other ports, IP addresses, other `*.mongodb.net`
  clusters) is refused by the bridge before it reaches the proxy. An open proxy (no password asked) is refused.
  The list is looked up again **every hour** in the background (a failed lookup keeps the old list and retries in
  5 min), and at once after a refused destination (Atlas may have replaced a server).
- Timeouts: 8 s to connect / TLS-handshake, 5 min idle; at most 64 bridge connections per server instance.
  Backpressure in both directions: a slow reader holds the sender back (no unbounded memory per connection).
- Logs: `category=proxy_tls | proxy_auth_failed | proxy_refused | proxy_unreachable | proxy_config` with a safe
  reason ("the proxy's certificate is not signed by MONGODB_PROXY_TLS_CA", …); never hosts, IPs or secrets.
- Locally (not Vercel) nothing changes: no proxy variables → direct connection.

### Environment variables (Vercel → Settings → Environment Variables; never `NEXT_PUBLIC_`)
| name | value |
|---|---|
| `MONGODB_PROXY_HOST` | the VM's **reserved public IP** |
| `MONGODB_PROXY_PORT` | stunnel's TLS port (your choice, e.g. a random 40000-60000) |
| `MONGODB_PROXY_USERNAME` / `MONGODB_PROXY_PASSWORD` | the Dante user / its long random password |
| `MONGODB_PROXY_TLS_CA` | `ca.crt` (PEM, or its base64 on one line) |
| `MONGODB_PROXY_TLS_CERT` / `MONGODB_PROXY_TLS_KEY` | `client.crt` / `client.key` (base64 recommended) — **secret** |
| `MONGODB_PROXY_TLS_SERVERNAME` | optional (only if the proxy certificate is for a DNS name instead of the IP) |
| `MONGODB_PROXY_MODE` | leave empty (`auto`). `off` = direct (only if Atlas allowed Vercel's IPs — it does not) |

Base64 in PowerShell: `[Convert]::ToBase64String([IO.File]::ReadAllBytes("ca.crt"))`

### Free VM — honest limits (check the providers' current pages before relying on them)
| provider | cost | stable IP | limits / risks |
|---|---|---|---|
| **Oracle Cloud Always Free** | ₹0 within the Always Free limits; a payment card is needed to sign up (verification) | **reserved public IP** (Oracle: no charge for reserved public IPs) | Ampere A1 capacity is often **"Out of host capacity"** in popular regions (the AMD micro shape is an alternative); your home region cannot be changed; **idle Always Free VMs may be stopped** (95th-percentile CPU under 20% for 7 days) — a tiny proxy looks idle; free limits can change; no guarantee of permanent free hosting |
| Google Cloud e2-micro (free tier) | VM free in some US regions; only **1 GB outbound per month** free | external IP | all database traffic back to Vercel counts as outbound → likely to exceed the free 1 GB |

Nothing here creates an IP for you: use the reserved IP your provider shows you.

### Step by step (manual — nothing here was done for you)

> **Verification status: PENDING.** Steps A–H below have **not** been run on a real VM, real Oracle networking,
> real stunnel / Dante, real Vercel or a real Atlas user. The app code was tested only against local test
> proxies (see "How it is tested"). Service names and package details differ between Ubuntu versions: check each
> command's output; do not assume it worked.

**A. VM.** Create an Always Free Ubuntu VM near your Atlas region and Vercel's function region (default
Washington DC, `iad1`). Networking → IP Management → **Reserve** a public IP and attach it to the VM. SSH with a key
only; `sudo apt install -y unattended-upgrades`.

**B. Certificates — on YOUR PC** (Git Bash: prefix with `MSYS_NO_PATHCONV=1`; or WSL). Keep `ca.key` offline, never upload it.
```bash
# Your private CA (10 years):
openssl req -x509 -newkey rsa:3072 -nodes -keyout ca.key -out ca.crt -days 3650 -subj "/CN=TaleTalk Proxy CA" \
  -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign"
# The proxy's certificate for its reserved IP (renew yearly):
openssl req -newkey rsa:2048 -nodes -keyout proxy.key -out proxy.csr -subj "/CN=taletalk-proxy"
printf "basicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:<RESERVED_IP>\n" > proxy.ext
openssl x509 -req -in proxy.csr -CA ca.crt -CAkey ca.key -CAcreateserial -out proxy.crt -days 397 -extfile proxy.ext
# The client certificate for Vercel (mutual TLS):
openssl req -newkey rsa:2048 -nodes -keyout client.key -out client.csr -subj "/CN=taletalk-vercel"
printf "basicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=clientAuth\n" > client.ext
openssl x509 -req -in client.csr -CA ca.crt -CAkey ca.key -CAcreateserial -out client.crt -days 397 -extfile client.ext
```
Copy to the VM: `proxy.crt`, `proxy.key`, `ca.crt`. Give Vercel: `ca.crt`, `client.crt`, `client.key`.

Keys must stay **unencrypted** for the app (`-nodes` above); if yours has a passphrase:
`openssl pkey -in client.key -out client-plain.key` (the app refuses encrypted keys with a clear message).

**C. Dante — localhost only** (`sudo apt install -y dante-server`).

*Login (how Dante checks the password).* `socksmethod: username` checks the user name + password against the VM's
**system accounts** (`/etc/passwd` + `/etc/shadow`; that is why `user.privileged: root` is needed). Make a login-less
account just for the proxy, with a long random password (1-255 bytes; RFC 1929):
```bash
sudo useradd --no-create-home --shell /usr/sbin/nologin taletalk-proxy
openssl rand -base64 32          # → the proxy password (put it ONLY in MONGODB_PROXY_PASSWORD)
sudo passwd taletalk-proxy        # paste it twice
```
Alternative with **PAM** (only if you need PAM rules): use `socksmethod: pam.username` in both places below, add
`pam.servicename: sockd`, and create `/etc/pam.d/sockd` with `auth required pam_unix.so` and
`account required pam_unix.so`. Do not mix the two methods. SSH stays key-only (`PasswordAuthentication no` in
`/etc/ssh/sshd_config`), so the proxy password cannot be used for SSH (the account has no shell anyway).

Your 3 Atlas servers: `nslookup -type=SRV _mongodb._tcp.<your-cluster>.mongodb.net`. `/etc/danted.conf`:
```
logoutput: syslog
internal: 127.0.0.1 port = 1080
external: <INTERFACE>          # ip -br addr
clientmethod: none
socksmethod: username
user.privileged: root
user.unprivileged: nobody
timeout.negotiate: 30
timeout.io: 600
client pass { from: 127.0.0.1/32 to: 0.0.0.0/0  log: error }
socks pass  { from: 127.0.0.1/32 to: <atlas-server-1> port = 27017  command: connect  socksmethod: username  log: error connect }
socks pass  { from: 127.0.0.1/32 to: <atlas-server-2> port = 27017  command: connect  socksmethod: username  log: error connect }
socks pass  { from: 127.0.0.1/32 to: <atlas-server-3> port = 27017  command: connect  socksmethod: username  log: error connect }
socks block { from: 0.0.0.0/0 to: 0.0.0.0/0  log: connect error }
```
Dante only listens on 127.0.0.1, so only stunnel (after TLS + client certificate) can reach it.
```bash
sudo systemctl enable --now danted && sudo systemctl restart danted
sudo ss -ltnp | grep 1080        # must show 127.0.0.1:1080 ONLY (never 0.0.0.0:1080)
```
If Atlas ever changes the server names (Atlas emails you, or the app logs `proxy_refused`), update the three
`socks pass` lines and `sudo systemctl restart danted`. Dante resolves the names on the VM.

**D. stunnel — the only public port** (`sudo apt install -y stunnel4`). Files and permissions (stunnel re-reads the
key after it drops root on a reload, so its group must be able to read it):
```bash
sudo install -m 644 -o root -g root     proxy.crt ca.crt /etc/stunnel/
sudo install -m 640 -o root -g stunnel4 proxy.key        /etc/stunnel/
sudo install -m 644 -o root -g root     ca.crl           /etc/stunnel/   # from "Revocation" below (make it first)
```
`/etc/stunnel/taletalk.conf`:
```
setuid = stunnel4
setgid = stunnel4
pid    = /run/stunnel4/taletalk.pid

[taletalk-socks]
accept  = 0.0.0.0:<PROXY_PORT>
connect = 127.0.0.1:1080
cert    = /etc/stunnel/proxy.crt
key     = /etc/stunnel/proxy.key
CAfile  = /etc/stunnel/ca.crt
CRLfile = /etc/stunnel/ca.crl
verifyChain = yes
requireCert = yes
sslVersionMin = TLSv1.2
TIMEOUTidle = 600
```
*Service.* The unit name depends on the Ubuntu / stunnel package version — check which one you have:
```bash
systemctl list-unit-files 'stunnel*'
# a) "stunnel@.service" listed  → one instance per file:  sudo systemctl enable --now stunnel@taletalk
# b) only "stunnel4.service"    → starts every /etc/stunnel/*.conf:  sudo systemctl enable --now stunnel4
#    (very old releases: also set ENABLED=1 in /etc/default/stunnel4)
sudo systemctl status stunnel@taletalk   # or: stunnel4   → must be "active (running)"
sudo ss -ltnp | grep <PROXY_PORT>        # stunnel on 0.0.0.0:<PROXY_PORT>
sudo journalctl -u stunnel@taletalk -n 50   # (or -u stunnel4) errors such as "CRL has expired" show here
```
Fail-closed check: `sudo systemctl stop danted` → the app must log `category=…` and `/api/health` must answer 503
(never a direct connection); start it again. Same with stunnel stopped (port closed → `proxy_unreachable`).
> Vercel's IPs change, so the stunnel port must accept connections from any source IP. Only clients with a
> certificate signed by your CA pass TLS, then Dante wants its password, then only your 3 Atlas servers are reachable.
> This is the proxy's listener — **the Atlas allowlist stays one `/32`**.

**E. Firewall (two layers).**
1. Oracle VCN → Security List (or a Network Security Group) ingress rules: TCP `<PROXY_PORT>` from `0.0.0.0/0`
   (Vercel's IPs change; TLS + client certificate + password protect it), TCP 22 **from your own IP `/32` only**.
   Nothing else (no 1080).
2. On the VM (Oracle's Ubuntu images use iptables with a final `REJECT` rule in `INPUT`; do **not** also enable
   `ufw`, the two fight each other):
```bash
sudo apt install -y iptables-persistent        # (often already installed; it provides netfilter-persistent)
sudo iptables -L INPUT -n --line-numbers       # note the line number N of "REJECT all … icmp-host-prohibited"
# Insert BEFORE that line (N): first the connection limit, then the accept rule.
sudo iptables -I INPUT N   -p tcp --dport <PROXY_PORT> -m conntrack --ctstate NEW -m connlimit --connlimit-above 300 -j REJECT --reject-with tcp-reset
sudo iptables -I INPUT N+1 -p tcp --dport <PROXY_PORT> -m conntrack --ctstate NEW -j ACCEPT
sudo iptables -L INPUT -n --line-numbers       # both new lines are ABOVE the REJECT line; no rule for 1080
sudo netfilter-persistent save                 # writes /etc/iptables/rules.v4 (survives a reboot)
sudo reboot                                    # then check again:
sudo iptables -L INPUT -n --line-numbers && sudo ss -ltnp | grep -E '1080|<PROXY_PORT>'
```
From your PC (PowerShell): `Test-NetConnection <RESERVED_IP> -Port <PROXY_PORT>` → `TcpTestSucceeded : True`;
`Test-NetConnection <RESERVED_IP> -Port 1080` → `False` (must stay closed).
Open-relay check from your PC: a SOCKS5 request **without** the client certificate must fail at TLS, and with the
certificate but to `example.com:443` must be refused by Dante.

**F. Atlas (least privilege).** Database Access:
- the **app user**: **only `readWrite` on `Taletalk`** → `MONGODB_URI` (Vercel + `.env.local`);
- a separate **test user** (only for the local test scripts): `readWrite` + `dbAdmin` on **`taletalk_test` only**
  → `MONGODB_TEST_URI` in `.env.local` (never on Vercel). The tests delete `taletalk_test`, so they never use the
  app user (which cannot do that).

Delete the old `atlasAdmin` user afterwards. Network Access → `<reserved IP>/32` (+ your home IP `/32` for local
work). Never `0.0.0.0/0`.

**G. Test from your PC first** (values only in this PowerShell window; not in `.env.local`):
```powershell
$env:VERCEL="1"   # use Vercel's rules (proxy + TLS required)
$env:MONGODB_PROXY_HOST="<RESERVED_IP>"; $env:MONGODB_PROXY_PORT="<PROXY_PORT>"
$env:MONGODB_PROXY_USERNAME="taletalk-proxy"; $env:MONGODB_PROXY_PASSWORD="<proxy password>"
$env:MONGODB_PROXY_TLS_CA=[Convert]::ToBase64String([IO.File]::ReadAllBytes("ca.crt"))
$env:MONGODB_PROXY_TLS_CERT=[Convert]::ToBase64String([IO.File]::ReadAllBytes("client.crt"))
$env:MONGODB_PROXY_TLS_KEY=[Convert]::ToBase64String([IO.File]::ReadAllBytes("client.key"))
node scripts/db-diagnose.mjs     # all steps must PASS, including 5 (readWrite only)
Remove-Item Env:VERCEL, Env:MONGODB_PROXY_*
```

**H. Vercel.** Add the variables above (Production + Preview) and the new `MONGODB_URI`. Deploy a **Preview**:
`/api/health` must return `{"ok":true,…}` and the logs must show no `category=` lines. Then Production.

**Rollback:** remove the proxy variables → the app stops connecting on Vercel (fail closed, by design). To run
without the proxy you would have to set `MONGODB_PROXY_MODE=off` **and** allow Vercel's IPs in Atlas — not recommended.

**Renewal and rotation** (all on your PC with `ca.key`; put reminders in your calendar):
- *Proxy certificate* (`proxy.crt`, 397 days; expired → app logs `category=proxy_tls` "has expired"): make a new one
  with step B (same CA), copy `proxy.crt` + `proxy.key` to the VM (permissions as in D), restart stunnel. Nothing
  changes on Vercel.
- *Client certificate* (`client.crt`, 397 days) — no downtime: make a new client certificate (step B) → put it in
  `MONGODB_PROXY_TLS_CERT` / `_KEY` on Vercel → redeploy → check `/api/health` → then **revoke the old one** (below).
- *CA* (every few years, or **at once if `ca.key` may have leaked**): make a new CA and new proxy + client
  certificates. Put **both** CA certificates in `MONGODB_PROXY_TLS_CA` (old + new PEM blocks in one value) and in
  stunnel's `CAfile`, deploy, switch the proxy and client certificates to the new ones, then remove the old CA from
  both places.

**Revocation (client certificates).** stunnel refuses revoked client certificates via `CRLfile`. One-time setup in
the folder with `ca.key` (`ca.cnf`):
```
[ ca ]
default_ca = taletalk
[ taletalk ]
database         = ./index.txt
crlnumber        = ./crlnumber
default_md       = sha256
default_crl_days = 397
```
```bash
touch index.txt && echo 1000 > crlnumber
openssl ca -config ca.cnf -keyfile ca.key -cert ca.crt -gencrl -out ca.crl          # an empty CRL (needed by stunnel)
# To revoke a client certificate (e.g. a leaked client.key, or the old one after a rotation):
openssl ca -config ca.cnf -keyfile ca.key -cert ca.crt -revoke old-client.crt
openssl ca -config ca.cnf -keyfile ca.key -cert ca.crt -gencrl -out ca.crl
openssl crl -in ca.crl -noout -text | grep -A1 "Serial"                              # the revoked serial is listed
```
Copy `ca.crl` to `/etc/stunnel/` and restart stunnel. **The CRL itself expires** (`default_crl_days`): make a new
one (`-gencrl`) at least yearly, or stunnel refuses **every** client ("CRL has expired") — fail closed.
The app has no CRL for the **proxy's** certificate: if `proxy.key` leaks, rotate the CA (above).
*Verification of the CRL on a real stunnel is pending: after setup, revoke a test client certificate and check that
it is refused while the current one still works.*

### How it is tested
- `node scripts/test-db-proxy-tls.mjs --live` (needs `openssl`; makes throwaway certificates in a temp folder):
  Vercel policy (no proxy / no TLS → refused), TLS with your CA (IP and DNS-name certificates), **wrong CA, wrong
  name, expired certificate, plain port instead of TLS** → refused, **mutual TLS** (accepted / missing / wrong CA),
  wrong SOCKS5 password, **destination rules** (only the exact Atlas servers on 27017), open proxy refused,
  unreachable proxy, TLS timeout, wrong database password reaches Atlas → `auth_failed`.
  Without `--live` (no Atlas): TLS material checks (broken PEM, leaf certificate as CA, **encrypted key**,
  **certificate / key mismatch**) → safe `proxy_config`, no crash; SOCKS5 method reply split over two TCP chunks;
  connect timer cleared on early hang-up; allowlist refresh; **64 MB in each direction with a paused reader → under
  1 MB held** (a control run with backpressure switched off holds all 64 MB, so the test really detects it).
- The whole app through a local mutual-TLS test proxy: `scripts/test-e2e.mjs`; simulated Vercel servers:
  TLS proxy → `/api/health` 200; no proxy → 503 `not_configured`; wrong CA → 503 with `category=proxy_tls`.
- Destructive test scripts (`test-e2e`, `test-friend`, `test-watch`, `test-auth-hosts`) need `MONGODB_TEST_URI`
  (the test user from step F) and a `*_test` database; start the app under test with
  `MONGODB_URI="$MONGODB_TEST_URI" MONGODB_DB_NAME=taletalk_test`.
- **Not tested (pending):** the real VM, stunnel (incl. `CRLfile`, service names), Dante (incl. PAM), Oracle
  networking and iptables persistence, Vercel → VM latency, the real Atlas users, certificate renewal on a real host.

Sources: [MongoDB Node.js driver: SOCKS5 proxy](https://www.mongodb.com/docs/drivers/node/current/security/socks/) ·
[Oracle Always Free resources](https://docs.oracle.com/iaas/Content/FreeTier/resourceref.htm) ·
[Oracle public IP addresses](https://docs.oracle.com/iaas/Content/Network/Tasks/managingpublicIPs.htm) ·
[Google Cloud free tier](https://cloud.google.com/free/docs/compute-getting-started)
