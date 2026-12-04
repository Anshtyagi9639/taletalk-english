# TaleTalk

Learn English with stories, speaking and daily practice. A personal app.

- Plan and rules: [CLAUDE.md](CLAUDE.md)
- What is done: [PROGRESS.md](PROGRESS.md)
- **Database: PostgreSQL on Neon (Free) + Vercel — setup, data copy, cutover: [docs/NEON.md](docs/NEON.md)**
- Old MongoDB Atlas setup and network options (history; only needed for the one-time copy): [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)

## What you need
- **Node.js 22 or newer** (24 LTS is best). Check with `node -v`.
- A **MongoDB Atlas** cluster (database; the free M0 tier is enough) — login is built in (Better Auth, stored in MongoDB).
- An **OpenAI API key** (main AI, paid per use) — platform.openai.com → **API keys**. API billing is separate
  from a ChatGPT subscription: add credit at platform.openai.com → **Billing**.
- A free **Groq API key** (backup AI + speech-to-text) — console.groq.com → **API Keys** (no card needed).
- Everything else is free. Voices run in the browser (Kokoro, open source).

## Run on your computer
```bash
npm install
cp .env.example .env.local   # then put your real keys in .env.local (NEVER in .env.example)
npm run dev                  # open http://localhost:3000
```

### Environment variables (`.env.local`)
| Name | What it is |
|---|---|
| `OPENAI_API_KEY` | OpenAI API key (server only, never `NEXT_PUBLIC_`) |
| `OPENAI_MODEL` | `gpt-6-luna` (must read images + support JSON schema; `gpt-5.4-mini` also tested) |
| `GROQ_API_KEY` | Groq key (free tier, server only) — used when OpenAI has no credit, is rate-limited or busy |
| `GROQ_MODEL` | `openai/gpt-oss-120b` (≈ 1,000 free requests a day) |
| `GROQ_STT_MODEL` | `whisper-large-v3-turbo` (speech-to-text for Speak and Interview) |
| `DATABASE_URL` | Neon → Connect → **pooled** string (`-pooler`, keep `sslmode=require&channel_binding=require`). Server only. See docs/NEON.md |
| `DATABASE_URL_UNPOOLED` | Neon **direct** string — only for `npm run db:migrate` and the data copy from your PC (never on Vercel) |
| `TEST_DATABASE_URL` | **Tests only** (never Vercel): a `*_test` database (Neon test branch) or the local test server |
| `MONGODB_URI` / `MONGODB_DB_NAME` | Old database: only the source of the one-time copy (`scripts/migrate-mongo-to-postgres.mjs`) |
| `MONGODB_PROXY_HOST` / `_PORT` / `_USERNAME` / `_PASSWORD` | **Required on Vercel**: fixed-IP SOCKS5 proxy (Atlas allows only its IP). Leave empty locally. See docs/DEPLOYMENT.md section 4 |
| `MONGODB_PROXY_TLS_CA` (+ optional `_SERVERNAME`, `_CERT`, `_KEY`) | **Required on Vercel**: TLS to the proxy with your own CA; `_CERT`/`_KEY` = client certificate (mutual TLS) |
| `MONGODB_PROXY_MODE` | `auto` (default), `required` or `off` |
| `BETTER_AUTH_SECRET` | Long random secret for login cookies (see `.env.example`; a different one on Vercel) |
| `BETTER_AUTH_URL` | **Required on Vercel**: your production link, e.g. `https://taletalk-english.vercel.app` (only listed hosts may use login) |
| `BETTER_AUTH_HOSTS` | Optional: extra exact hosts for login (custom domain, one Preview link). No wildcards |
| `BETTER_AUTH_VERCEL_PROJECT` / `BETTER_AUTH_VERCEL_TEAM` | Optional: trust this project's own Preview links (`<project>-<id>-<team>.vercel.app`) |

### Database
Nothing to paste: on the first request the app creates its collections and indexes in MongoDB.
Check it any time: `/api/health` answers `{"ok":true}` when the database is reachable.
(The old `supabase/` SQL files are kept only as history and for the one-time data copy.)

### Watch & Read (Reader → Watch & Read)
Paste a YouTube link, then paste the transcript or upload a TXT / VTT / SRT file. YouTube's official API gives captions
only to the video's **owner**, so the app never loads other people's captions by itself (no scraping).
Optional extras (see `.env.example`): `YOUTUBE_API_KEY` (title + caption/embedding checks) and
`GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` ("import my own captions" for videos on your channel).

### Atlas security (do this once)
- **Database Access**: a user for the app with the built-in role **readWrite** on your database only
  (not "Atlas admin"), with a long random password.
- **Network Access**: Vercel's free plan has no fixed IP address, so the app needs `0.0.0.0/0`
  (this is also what MongoDB's own Vercel integration sets). The strong password, TLS (always on in
  Atlas) and the readWrite-only user protect it. A fixed IP needs a paid plan (Vercel Pro Static IPs or a proxy).
- The free M0 cluster **pauses after 30 days without use** (you get an email 7 days before). Using the app keeps it awake.

### Old Supabase data (optional, one time)
1. Sign up again in the app with the **same email** (passwords cannot be copied).
2. Put `SUPABASE_URL` and `SUPABASE_SECRET_KEY` in `.env.local`.
3. `node scripts/migrate-from-supabase.mjs` (dry run: only counts) → `--run` (copy; safe to repeat) →
   if needed `--rollback` (removes only what it copied). Supabase itself is only read, never changed.

### Tests
Run against a **separate test database** in `TEST_DATABASE_URL` — on your computer (`scripts/pg-local.mjs`) or a
Neon database whose name ends with `_test`; never the app's `DATABASE_URL`, never on Vercel. It is emptied afterwards.
The app under test uses the same database:
```bash
npm run build
node scripts/pg-local.mjs &                                    # a throwaway local PostgreSQL (or use a Neon "test" branch)
export TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55432/postgres
DATABASE_URL=$TEST_DATABASE_URL npm run db:migrate
DATABASE_URL=$TEST_DATABASE_URL npm run build && DATABASE_URL=$TEST_DATABASE_URL npx next start -p 3002
BASE=http://localhost:3002 node scripts/test-e2e.mjs                                  # login + database (AI=1 adds Talk)
BASE=http://localhost:3002 node scripts/test-friend.mjs                               # Talk to a Friend (~10 small AI calls)
BASE=http://localhost:3002 node scripts/test-watch.mjs                                # Watch & Read (~5 small AI calls)
BASE=http://localhost:3002 node scripts/test-migration.mjs                            # MongoDB → PostgreSQL copy + old passwords/sessions
node scripts/test-db-layer.mjs                                                         # data layer: isolation, upserts, search, TLS rules (own local db)
node scripts/test-watch-unit.mjs                                                       # Watch & Read helpers (no server)
node scripts/test-auth-hosts-unit.mjs                                                  # login host allowlist (no server)
node scripts/test-db-errors.mjs [--live]                                               # database error categories + redaction
node scripts/test-db-proxy.mjs [--live]                                                # SOCKS5 proxy settings + real connections via a local test proxy
node scripts/test-db-proxy-tls.mjs [--live]                                            # TLS bridge: certificates, PEM checks, backpressure, mutual TLS, destination rules (needs openssl)
node scripts/db-diagnose-pg.mjs                                                        # check YOUR PostgreSQL (Neon) connection (no secrets printed)
node scripts/db-diagnose.mjs                                                           # old: check the MongoDB connection (source of the copy)
# scripts/test-auth-hosts.mjs: real origin (CSRF) checks on a simulated Vercel server (see the file header)
```

## Put it on the internet (Vercel) — step by step
1. **Check your secrets first.** Open `.env.example`: it must have only fake values
   (empty keys, `<user>:<password>` placeholders). Real keys go only in `.env.local`, which git ignores.
   Run `git status` and make sure `.env.local` is NOT in the list.
2. **GitHub**: create a **private** repository and push the project
   (`git add .` → `git commit -m "TaleTalk"` → `git push`).
3. **MongoDB Atlas**: readWrite user + Network Access as described above.
4. **Vercel**: go to vercel.com → **Add New… → Project** → import your GitHub repository.
   Vercel finds Next.js by itself. (Node.js 22+ is set in `package.json`.)
5. **Environment variables**: before you press Deploy, open **Environment Variables** and add every
   line from your `.env.local` (name + value). You can also add them later in
   Project → Settings → Environment Variables, then **Redeploy**.
6. **Deploy** → after 1–2 minutes you get a link like `https://taletalk-yourname.vercel.app`.
7. Open `https://<your-app>.vercel.app/api/health`: it must say `"ok":true`. Then create your account.
8. **On your phone**: open the link and log in.
   - Android (Chrome): menu ⋮ → **Add to Home screen** / **Install app**.
   - iPhone (Safari): Share → **Add to Home Screen**.
   The microphone works on the Vercel link (it needs https).
9. **Updates**: every `git push` to GitHub updates the app automatically.

## Costs
- MongoDB Atlas (M0) and Vercel: free plans are enough for one person.
- AI: OpenAI first (paid per use — see platform.openai.com → Usage), Groq free tier as backup for text.
  The app limits each user to 20 AI requests a minute and 1,500 a day.
  See **Settings → AI usage** and **Settings → AI check**.
- Voices: Kokoro runs in your browser (downloads once, ~90–300 MB, then cached); Talk uses the
  browser's free live speech recognition (Chrome, Edge, Safari).
- Practice text is sent to the AI service: never type passwords or private details.
