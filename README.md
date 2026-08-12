# Agent Frank — backend

Runs continuously as a server (not a browser tab). Checks every hour whether
a real day has passed and, if so, drafts and sends the next outreach or
follow-up for every lead in auto-pilot — same pipeline logic as the console
prototype, just running unattended.

## Local run

```
npm install
cp .env.example .env    # fill in ADMIN_KEY, ANTHROPIC_API_KEY, RESEND_API_KEY, RESEND_FROM_ADDRESS
npm start
```

Open `public/index.html` in a browser (or just hit `http://localhost:3000`),
enter `http://localhost:3000` as the API URL and your `ADMIN_KEY`, and click Connect.

## Deploy to Render (same pattern as the Dripline backend)

1. Push this folder to a new GitHub repo (e.g. `uncutbiz/agent-frank-backend`).
2. In Render: New → Web Service → connect the repo.
3. Build command: `npm install`. Start command: `npm start`.
4. Environment variables (Render dashboard → Environment):
   - `ADMIN_KEY` — pick a real one, don't reuse `BumpyShow2026` in production
   - `ANTHROPIC_API_KEY`
   - `RESEND_API_KEY`
   - `RESEND_FROM_ADDRESS` — must be on a domain verified in Resend
   - `DATA_DIR` — set to `/data` once you attach a disk (next step)
5. **Attach a Persistent Disk** (Render dashboard → Disks) mounted at `/data`.
   Without this, `leads.json` / `settings.json` / `log.json` reset on every
   redeploy — the same issue already flagged on the Dripline backend, and it
   applies here for the same reason: Render's filesystem is ephemeral outside
   a mounted disk.
6. Deploy. Visit `https://your-app.onrender.com/api/health` to confirm it's up.

## Connecting inbound replies ("Frank checks email")

This is what lets the pipeline move a lead to "Replied" automatically the
moment they answer, instead of you clicking a button:

1. In Resend: Domains → add/verify a domain (or use their free `*.resend.app`
   testing address if you just want to try it first).
2. Resend: Webhooks → Add Endpoint → URL = `https://your-app.onrender.com/api/webhooks/resend`,
   subscribed to `email.received` (add `email.bounced` too if you want bounce logging).
3. Resend gives you a signing secret (`whsec_...`) when you create it — put
   that in `RESEND_WEBHOOK_SECRET` (env var) or paste it into the console's
   Settings modal.
4. Send a real reply to the inbound address and check the Activity Log tab —
   you should see "Inbound reply detected" within a few seconds.

Note: Resend's inbound webhook only carries sender/subject metadata, not the
full body — which is fine for this use case since we only need to know *that*
someone replied, not parse what they said.

## Using it

Open `public/index.html` (host it as a static site, or just open the file
locally) and connect it to your Render URL + admin key. Add leads, flip
Settings → Mode to auto-pilot, and leave it. The server ticks on its own —
close the laptop, check back from your phone by opening the same page and
connecting again.

## What's real vs. what needs your setup

- **Drafting** — real, via Claude, once `ANTHROPIC_API_KEY` is set. Falls
  back to a plain template if it's missing, so the pipeline still runs.
- **Sending** — real, via [Resend](https://resend.com), once
  `RESEND_API_KEY` + a verified `RESEND_FROM_ADDRESS` are set. Until then,
  messages sit in "ready" status — drafted but not sent, visible in Approvals.
- **LinkedIn** — intentionally not automated. Messaging bots violate
  LinkedIn's terms and risk your account. Export leads via CSV and do that
  channel by hand.
- **Deliverability** — a brand-new sending domain has no reputation. Warm it
  up (start with low daily volume, get a few real replies) before pushing
  volume, or good drafts land in spam regardless of the tech working.
