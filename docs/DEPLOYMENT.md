# TaleTalk — local Windows setup, database diagnostics and network options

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
| `proxy_refused` | the proxy's rules do not allow the destination | the proxy's allowed destinations (your Atlas hosts, port 27017) |

With the proxy, `network_blocked` means: the proxy reached Atlas, but Atlas refused — usually **the proxy's IP is not
in Atlas Network Access**. Log lines then say `via=proxy`.

Tested: `auth_failed`, `dns`, `network_blocked` (refused port) and `timeout` with real driver errors
(`node scripts/test-db-errors.mjs --live`). Not tested live: an IP missing from Atlas Network Access
(that would need an Atlas change); its category is based on the driver's known error messages.

## 3. Vercel Hobby + restricted Atlas: the network problem

Without proxy settings **the app connects directly from Vercel Functions to Atlas** (`lib/db/mongo.ts`): Better Auth,
every page that shows your data, every Server Action and some API routes open a MongoDB connection from Vercel.
**Chosen solution (implemented in the app): a SOCKS5 proxy on a free fixed-IP VM — see section 4.**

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

## 4. SOCKS5 proxy with a fixed IP (chosen; app support implemented)

```
Browser ─HTTPS─▶ Vercel Hobby (Next.js) ─TLS to Atlas, tunnelled─▶ SOCKS5 proxy on a free VM (reserved IP) ─▶ Atlas M0
                                                                                   Atlas Network Access: <reserved IP>/32 only
```

**What the app does** (`lib/db/mongo.ts`, `lib/db/proxy-config.ts`):
- All four `MONGODB_PROXY_HOST`, `MONGODB_PROXY_PORT`, `MONGODB_PROXY_USERNAME`, `MONGODB_PROXY_PASSWORD` set →
  the one shared MongoDB client (also used by Better Auth) connects through the proxy. None set → direct (local dev).
- Some set / invalid port or host → **no connection at all** (`proxy_config`): `/api/health` 503 `not_configured`,
  login answers "not set up". It never silently falls back to a direct connection.
- TLS to Atlas is forced on in proxy mode, and a `MONGODB_URI` with `tls=false` / invalid-certificate options is
  refused. Tested: the proxy only ever sees TLS records — never the database password or MongoDB commands.
- Values are never logged or shown (log redaction hides `*_PASSWORD`, `*_USERNAME`, `*_PROXY_HOST` values and IPs).
- Needs the `socks` package (now a direct dependency).

### Manual setup (you do this; nothing here was done for you)

**A. The VM (Oracle Cloud Always Free, or any host with a fixed public IP)**
1. Create an Always Free VM (Ubuntu) in a region close to your Atlas cluster and Vercel's function region
   (Vercel's default is Washington DC, `iad1`). Note: Oracle may stop Always Free VMs that look idle (CPU under 20%
   for 7 days) — keep an eye on `/api/health` and restart the VM if needed.
2. Networking → IP Management → **Reserved Public IPs** → reserve one, and assign it to the VM
   (Instance → Attached VNICs → IPv4 addresses → Edit → Reserved public IP). This is the IP Atlas will allow.
3. SSH with a key only (no password logins). Turn on automatic security updates (`unattended-upgrades`).

**B. The proxy (Dante)**
```bash
sudo apt update && sudo apt install -y dante-server
# A system user ONLY for the proxy (no shell, no home). Use a long random password (e.g. 32+ characters).
sudo useradd --no-create-home --shell /usr/sbin/nologin taletalk-proxy
sudo passwd taletalk-proxy
# Your 3 Atlas server names (needed below):
nslookup -type=SRV _mongodb._tcp.<your-cluster>.mongodb.net
ip -br addr          # the network interface name (e.g. ens3) for "external:"
```
`/etc/danted.conf` (pick your own high port, e.g. a random number between 40000 and 60000):
```
logoutput: syslog
internal: 0.0.0.0 port = <PROXY_PORT>
external: <INTERFACE>
clientmethod: none
socksmethod: username
user.privileged: root
user.unprivileged: nobody

# Who may talk to the proxy: anyone with the proxy user + password (Vercel's IPs change all the time).
client pass { from: 0.0.0.0/0 to: 0.0.0.0/0  log: error }

# Where the proxy may go: ONLY your three Atlas servers, port 27017. Everything else is blocked.
socks pass { from: 0.0.0.0/0 to: <atlas-server-1> port = 27017  command: connect  socksmethod: username  log: error connect }
socks pass { from: 0.0.0.0/0 to: <atlas-server-2> port = 27017  command: connect  socksmethod: username  log: error connect }
socks pass { from: 0.0.0.0/0 to: <atlas-server-3> port = 27017  command: connect  socksmethod: username  log: error connect }
socks block { from: 0.0.0.0/0 to: 0.0.0.0/0  log: connect error }
```
```bash
sudo systemctl enable --now danted && sudo systemctl status danted
```
> **Decision for you:** the `client pass from: 0.0.0.0/0` line (and the cloud firewall rule for the proxy port, step C)
> lets any IP *try* to log in to the **proxy** — needed because Vercel's IPs are not fixed. It is **not** the Atlas
> allowlist (Atlas stays at one `/32`). The proxy is protected by its password, and it only connects to your three
> Atlas servers; a stolen proxy password still does not give database access without the database user and password.

**C. Firewall on the VM**
- Oracle VCN → Security List (ingress): TCP `<PROXY_PORT>` (see the note above) and TCP 22 **from your own IP only**.
- Oracle's Ubuntu images also have their own iptables rules: allow the port there too, and limit connections, e.g.
  ```bash
  sudo iptables -I INPUT 6 -p tcp --dport <PROXY_PORT> -m connlimit --connlimit-above 100 -j DROP
  sudo iptables -I INPUT 7 -p tcp --dport <PROXY_PORT> -j ACCEPT
  sudo netfilter-persistent save
  ```
- Optional: fail2ban on the Dante authentication failures in syslog.

**D. Atlas (Security)**
1. **Database Access**: a dedicated user with **only `readWrite` on `Taletalk`** (not Atlas admin); put it in `MONGODB_URI`.
2. **Network Access**: add `<reserved IP>/32` ("Vercel proxy"). Keep your home IP `/32` for local development.
   Never `0.0.0.0/0`.

**E. Test the proxy from your PC before Vercel** (values only in this PowerShell window, not in `.env.local`):
```powershell
$env:MONGODB_PROXY_HOST="<reserved IP>"; $env:MONGODB_PROXY_PORT="<PROXY_PORT>"
$env:MONGODB_PROXY_USERNAME="taletalk-proxy"; $env:MONGODB_PROXY_PASSWORD="<proxy password>"
node scripts/db-diagnose.mjs        # step 3 "proxy SOCKS5" and step 4 must PASS (Atlas sees the proxy's IP)
Remove-Item Env:MONGODB_PROXY_*     # back to direct mode
```

**F. Vercel → Settings → Environment Variables** (Production + Preview; never `NEXT_PUBLIC_`):
`MONGODB_PROXY_HOST`, `MONGODB_PROXY_PORT`, `MONGODB_PROXY_USERNAME`, `MONGODB_PROXY_PASSWORD`, the new `MONGODB_URI`
(readWrite user), plus `BETTER_AUTH_URL` etc. Deploy a **Preview** first: `/api/health` must be `{"ok":true,…}`
and Vercel → Logs must show no `category=` lines. Then promote to Production.

**Rollback:** remove the four `MONGODB_PROXY_*` variables in Vercel and redeploy (direct mode; that needs Atlas to
allow Vercel's IPs, so with a restricted list the app is offline until the proxy is back). Keep the VM until stable.

### How it is tested (`node scripts/test-db-proxy.mjs --live`)
A local test proxy (`scripts/socks5-test-proxy.mjs`, 127.0.0.1 only) with the real driver and the real cluster:
success, end-to-end TLS (the proxy only sees TLS records), wrong proxy password → `proxy_auth_failed`, unreachable
proxy → `proxy_unreachable`, destination not allowed → `proxy_refused`, proxy cannot reach Atlas → `network_blocked`,
wrong database password through the proxy → `auth_failed`; plus the settings rules (missing / invalid values).
The whole app was also run through the local test proxy (`scripts/test-e2e.mjs`: 44/44).
**Not tested:** a real VM, Dante, Oracle networking and Vercel → VM latency (they do not exist yet).

Sources: [MongoDB Node.js driver: SOCKS5 proxy](https://www.mongodb.com/docs/drivers/node/current/security/socks/) ·
[Oracle Always Free resources](https://docs.oracle.com/iaas/Content/FreeTier/resourceref.htm) ·
[Oracle public IP addresses](https://docs.oracle.com/iaas/Content/Network/Tasks/managingpublicIPs.htm)
