// Agent Frank — autonomous SDR backend
// Runs continuously on Render. File-based JSON persistence (same pattern as Dripline-backend).
// Node 18+ required (uses global fetch).

require('dotenv').config();
const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const { Resend } = require('resend');

const app = express();
app.use(cors());
app.use(express.json({ limit: '2mb', verify: (req, res, buf) => { req.rawBody = buf; } }));
app.use(express.text({ type: 'text/csv', limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 3000;
const ADMIN_KEY = process.env.ADMIN_KEY || 'BumpyShow2026';

// ---------------------------------------------------------------------------
// Persistence — plain JSON files. On Render, mount a Persistent Disk at
// /data (or wherever DATA_DIR points) or this resets on every redeploy —
// the exact same issue flagged on the Dripline backend.
// ---------------------------------------------------------------------------
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
const LEADS_FILE = path.join(DATA_DIR, 'leads.json');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const LOG_FILE = path.join(DATA_DIR, 'log.json');
const CLOCK_FILE = path.join(DATA_DIR, 'clock.json');

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return fallback; }
}
function writeJson(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

let leads = readJson(LEADS_FILE, []);
let settings = readJson(SETTINGS_FILE, {
  mode: 'auto',                 // 'auto' | 'co'
  intervalDays: 2,              // days between auto follow-ups
  fromName: 'Frank',
  replyTo: '',
  bizAddress: '',
  bookingLink: '',
  anthropicApiKey: process.env.ANTHROPIC_API_KEY || '',
  resendApiKey: process.env.RESEND_API_KEY || '',
  resendFromAddress: process.env.RESEND_FROM_ADDRESS || '',
  resendWebhookSecret: process.env.RESEND_WEBHOOK_SECRET || ''
});
let log = readJson(LOG_FILE, []);
let clock = readJson(CLOCK_FILE, { day: 0, lastAdvance: null });

let resendClient = settings.resendApiKey ? new Resend(settings.resendApiKey) : null;
function getResendClient() {
  if (settings.resendApiKey && (!resendClient || resendClient._key !== settings.resendApiKey)) {
    resendClient = new Resend(settings.resendApiKey);
    resendClient._key = settings.resendApiKey;
  }
  return settings.resendApiKey ? resendClient : null;
}

const save = {
  leads: () => writeJson(LEADS_FILE, leads),
  settings: () => writeJson(SETTINGS_FILE, settings),
  log: () => writeJson(LOG_FILE, log),
  clock: () => writeJson(CLOCK_FILE, clock)
};

function addLog(type, text) {
  log.push({ t: new Date().toISOString(), day: clock.day, type, text });
  if (log.length > 2000) log = log.slice(-2000); // keep file bounded
  save.log();
}

// ---------------------------------------------------------------------------
// Auth — same admin-key pattern as the Dripline admin dashboard
// ---------------------------------------------------------------------------
function requireAdmin(req, res, next) {
  const key = req.header('x-admin-key');
  if (key !== ADMIN_KEY) return res.status(401).json({ error: 'Invalid or missing x-admin-key header' });
  next();
}

// ---------------------------------------------------------------------------
// Lead model helpers
// ---------------------------------------------------------------------------
const STAGES = ['New', 'Researched', 'Outreach Sent', 'Follow-up 1', 'Follow-up 2', 'Replied', 'Meeting Booked', 'Closed'];
const DEAD_STAGE = 'No Response';

function uid() { return 'L' + Math.random().toString(36).slice(2, 10); }
function nextStage(stage) {
  const i = STAGES.indexOf(stage);
  if (i === -1 || i >= STAGES.length - 2) return stage;
  return STAGES[i + 1];
}

function templateMessage(lead, stage) {
  const first = (lead.name || '').split(' ')[0] || 'there';
  const templates = {
    'Researched': `Subject: Quick one for ${lead.company || 'you'}\n\nHi ${first},\n\nFlagged you as the right person to ask: how is the team currently handling ${lead.context ? lead.context.split('.')[0].toLowerCase() : 'this'}?\n\nWorth a 15-min conversation to see if there's a fit. Open to a quick call this week?\n\n— Frank`,
    'Follow-up 1': `Subject: Re: Quick one for ${lead.company || 'you'}\n\n${first} — following up in case this slipped down the inbox. Happy to send a short async overview instead of a call if that's easier.\n\n— Frank`,
    'Follow-up 2': `Subject: Last check-in\n\n${first}, I'll leave this here — if the timing's off right now, no worries. If priorities shift, I'm one reply away.\n\n— Frank`
  };
  return templates[stage] || `Subject: Checking in\n\nHi ${first}, checking in re: ${lead.company || ''}.\n\n— Frank`;
}

async function generateMessage(lead, stage) {
  const key = settings.anthropicApiKey;
  if (!key) return templateMessage(lead, stage);
  const prompt = `You are Frank, an AI Sales Development Rep. Write a short, sharp, human-sounding ${stage === 'Researched' ? 'first cold outreach email' : 'follow-up email'} to a prospect.
Prospect: ${lead.name}, ${lead.role || 'decision maker'} at ${lead.company || 'their company'}.
Context: ${lead.context || 'general B2B fit'}.
Rules: under 90 words, no corporate fluff, no em dashes, sign as "Frank". Include a one-line subject at the top prefixed with "Subject:".`;
  try {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: 'claude-sonnet-4-6', max_tokens: 300, messages: [{ role: 'user', content: prompt }] })
    });
    const data = await res.json();
    const text = data?.content?.find(c => c.type === 'text')?.text;
    return text || templateMessage(lead, stage);
  } catch (e) {
    console.error('Claude draft failed:', e.message);
    return templateMessage(lead, stage);
  }
}

function withComplianceFooter(body) {
  const addr = settings.bizAddress || '[Add business name + mailing address in Settings]';
  return `${body}\n\n—\n${addr}\nDon't want these emails? Just reply "unsubscribe" and you're off the list.`;
}

function splitSubjectBody(raw) {
  const m = raw.match(/^Subject:\s*(.+)\n+([\s\S]*)$/i);
  if (m) return { subject: m[1].trim(), body: m[2].trim() };
  return { subject: 'Following up', body: raw.trim() };
}

async function sendEmail(lead, msg) {
  const { subject, body } = splitSubjectBody(msg.body);
  const client = getResendClient();
  if (!client || !settings.resendFromAddress) {
    msg.status = 'ready';
    msg.deliveryMode = 'unconfigured';
    return { ok: false, reason: 'No Resend API key / from-address configured in Settings.' };
  }
  if (!lead.email) {
    msg.status = 'no-email';
    return { ok: false, reason: 'Lead has no email address on file.' };
  }
  try {
    const { data, error } = await client.emails.send({
      from: `${settings.fromName} <${settings.resendFromAddress}>`,
      to: [lead.email],
      reply_to: settings.replyTo || undefined,
      subject,
      text: body
    });
    if (error) {
      msg.status = 'ready';
      msg.deliveryMode = 'failed';
      return { ok: false, reason: `Resend error: ${error.message || JSON.stringify(error)}` };
    }
    msg.status = 'sent';
    msg.deliveryMode = 'live';
    msg.resendId = data?.id;
    return { ok: true };
  } catch (e) {
    msg.status = 'ready';
    msg.deliveryMode = 'failed';
    return { ok: false, reason: e.message };
  }
}

async function draftAndMaybeSend(lead, stage, autoSend) {
  const raw = await generateMessage(lead, stage);
  const body = withComplianceFooter(raw);
  const msg = { id: uid(), stage, body, day: clock.day, status: 'pending', deliveryMode: null };
  lead.messages.push(msg);
  lead.stage = stage;
  lead.lastTouch = clock.day;

  if (autoSend) {
    const result = await sendEmail(lead, msg);
    if (result.ok) addLog('sent', `LIVE SEND — ${stage} delivered to ${lead.email} (${lead.name}).`);
    else addLog('system', `${stage} drafted for ${lead.name} but not sent — ${result.reason}`);
  } else {
    addLog('system', `Draft ready for approval — ${lead.name}, stage: ${stage}.`);
  }
  save.leads();
  return msg;
}

// ---------------------------------------------------------------------------
// Day-advance engine — the actual sequencing logic, identical to the
// browser prototype, just running here instead.
// ---------------------------------------------------------------------------
async function advanceDay() {
  clock.day += 1;
  clock.lastAdvance = new Date().toISOString();
  save.clock();
  addLog('system', `— Day ${clock.day} begins —`);

  for (const lead of leads) {
    if (['Meeting Booked', 'Closed', 'Replied', DEAD_STAGE].includes(lead.stage)) continue;
    const elapsed = clock.day - lead.lastTouch;
    const dueForTouch = lead.stage === 'New' || elapsed >= settings.intervalDays;
    if (!dueForTouch) continue;

    if (lead.stage === 'Follow-up 2') {
      lead.stage = DEAD_STAGE;
      addLog('system', `${lead.name} marked no response — sequence closed.`);
      continue;
    }
    const stage = lead.stage === 'New' ? 'Researched' : nextStage(lead.stage);
    await draftAndMaybeSend(lead, stage, settings.mode === 'auto');
  }
  save.leads();
}

// ---------------------------------------------------------------------------
// Cron — checks once an hour whether 24h (real time) have passed since the
// last day-advance, and if so, runs it. This is what makes Frank run
// unattended: as long as the Render service is up, this keeps ticking with
// no browser tab, no laptop, nothing open on your end.
// ---------------------------------------------------------------------------
const REAL_MS_PER_DAY = 24 * 60 * 60 * 1000;
setInterval(async () => {
  const last = clock.lastAdvance ? new Date(clock.lastAdvance).getTime() : 0;
  if (Date.now() - last >= REAL_MS_PER_DAY) {
    try { await advanceDay(); } catch (e) { console.error('advanceDay failed:', e); }
  }
}, 60 * 60 * 1000); // check hourly

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------
app.get('/api/health', (req, res) => res.json({ ok: true, day: clock.day, leads: leads.length }));

// ---------------------------------------------------------------------------
// Inbound email webhook — this is what makes Frank "check email" on its own.
// Register this URL (https://your-app.onrender.com/api/webhooks/resend) in
// the Resend dashboard under Webhooks, subscribed to the email.received
// (and optionally email.bounced) events, on your inbound-enabled domain.
// Resend gives you a signing secret when you create the webhook — put that
// in RESEND_WEBHOOK_SECRET / Settings so requests can be verified as
// genuinely from Resend and not spoofed by someone hitting this URL.
// ---------------------------------------------------------------------------
app.post('/api/webhooks/resend', async (req, res) => {
  let event = req.body;
  try {
    if (settings.resendWebhookSecret) {
      const client = getResendClient() || new Resend('placeholder'); // verify() doesn't need a real API key
      event = client.webhooks.verify({
        payload: req.rawBody ? req.rawBody.toString() : JSON.stringify(req.body),
        headers: {
          'svix-id': req.header('svix-id'),
          'svix-timestamp': req.header('svix-timestamp'),
          'svix-signature': req.header('svix-signature')
        },
        secret: settings.resendWebhookSecret
      });
    }
  } catch (e) {
    console.error('Webhook signature verification failed:', e.message);
    return res.status(401).json({ error: 'invalid signature' });
  }

  try {
    if (event.type === 'email.received') {
      const fromAddress = extractEmailAddress(event.data.from);
      const lead = leads.find(l => l.email && l.email.toLowerCase() === fromAddress?.toLowerCase());
      if (lead && !['Meeting Booked', 'Closed'].includes(lead.stage)) {
        lead.stage = 'Replied';
        lead.lastTouch = clock.day;
        save.leads();
        addLog('system', `Inbound reply detected from ${lead.name} (${fromAddress}) — subject: "${event.data.subject || ''}". Marked Replied.`);
      } else if (!lead) {
        addLog('system', `Inbound email received from ${fromAddress || 'unknown sender'} — no matching lead on file.`);
      }
    } else if (event.type === 'email.bounced') {
      const fromAddress = extractEmailAddress(event.data.to?.[0] || event.data.to);
      const lead = leads.find(l => l.email && l.email.toLowerCase() === fromAddress?.toLowerCase());
      if (lead) addLog('system', `Hard bounce for ${lead.name} (${fromAddress}) — verify the address before sending again.`);
    }
  } catch (e) {
    console.error('Webhook processing error:', e);
  }
  res.json({ received: true });
});

function extractEmailAddress(raw) {
  if (!raw) return null;
  if (typeof raw === 'object' && raw.email) return raw.email;
  const m = String(raw).match(/<([^>]+)>/);
  return m ? m[1] : String(raw);
}

app.get('/api/state', requireAdmin, (req, res) => {
  res.json({ leads, settings: redactSettings(settings), log: log.slice(-300), day: clock.day });
});

function redactSettings(s) {
  return { ...s, anthropicApiKey: s.anthropicApiKey ? '••••set••••' : '', resendApiKey: s.resendApiKey ? '••••set••••' : '', resendWebhookSecret: s.resendWebhookSecret ? '••••set••••' : '' };
}

app.put('/api/settings', requireAdmin, (req, res) => {
  const allowed = ['mode', 'intervalDays', 'fromName', 'replyTo', 'bizAddress', 'bookingLink', 'anthropicApiKey', 'resendApiKey', 'resendFromAddress', 'resendWebhookSecret'];
  for (const k of allowed) {
    if (req.body[k] !== undefined && req.body[k] !== '••••set••••') settings[k] = req.body[k];
  }
  save.settings();
  addLog('system', 'Settings updated.');
  res.json({ ok: true, settings: redactSettings(settings) });
});

app.post('/api/leads', requireAdmin, (req, res) => {
  const { name, company, role, email, context } = req.body;
  if (!name) return res.status(400).json({ error: 'name is required' });
  const lead = { id: uid(), name, company: company || '', role: role || '', email: email || '', context: context || '', stage: 'New', lastTouch: clock.day, createdDay: clock.day, messages: [], meetingSlot: null };
  leads.push(lead);
  save.leads();
  addLog('system', `New lead file opened: ${name} (${company || 'no company'}).`);
  res.json(lead);
});

app.post('/api/leads/import', requireAdmin, (req, res) => {
  // Accepts raw CSV text, columns: name, company, role, email, context
  const text = typeof req.body === 'string' ? req.body : (req.body.csv || '');
  const lines = text.split(/\r?\n/).filter(l => l.trim().length);
  if (!lines.length) return res.status(400).json({ error: 'empty CSV' });
  const parseLine = (line) => {
    const out = []; let cur = ''; let inQ = false;
    for (const c of line) {
      if (c === '"') { inQ = !inQ; continue; }
      if (c === ',' && !inQ) { out.push(cur.trim()); cur = ''; continue; }
      cur += c;
    }
    out.push(cur.trim());
    return out;
  };
  const header = parseLine(lines[0]).map(h => h.toLowerCase());
  const idx = { name: header.indexOf('name'), company: header.indexOf('company'), role: header.indexOf('role'), email: header.indexOf('email'), context: header.indexOf('context') };
  let count = 0;
  for (let i = 1; i < lines.length; i++) {
    const row = parseLine(lines[i]);
    if (!row[idx.name]) continue;
    leads.push({
      id: uid(), name: row[idx.name], company: idx.company > -1 ? row[idx.company] : '', role: idx.role > -1 ? row[idx.role] : '',
      email: idx.email > -1 ? row[idx.email] : '', context: idx.context > -1 ? row[idx.context] : '',
      stage: 'New', lastTouch: clock.day, createdDay: clock.day, messages: [], meetingSlot: null
    });
    count++;
  }
  save.leads();
  addLog('system', `CSV import — ${count} leads added.`);
  res.json({ ok: true, added: count });
});

app.patch('/api/leads/:id', requireAdmin, (req, res) => {
  const lead = leads.find(l => l.id === req.params.id);
  if (!lead) return res.status(404).json({ error: 'not found' });
  const allowed = ['email', 'context', 'company', 'role', 'name'];
  for (const k of allowed) if (req.body[k] !== undefined) lead[k] = req.body[k];
  save.leads();
  res.json(lead);
});

app.post('/api/leads/:id/draft', requireAdmin, async (req, res) => {
  const lead = leads.find(l => l.id === req.params.id);
  if (!lead) return res.status(404).json({ error: 'not found' });
  const stage = lead.stage === 'New' ? 'Researched' : nextStage(lead.stage);
  const msg = await draftAndMaybeSend(lead, stage, false);
  res.json({ lead, msg });
});

app.post('/api/leads/:id/approve', requireAdmin, async (req, res) => {
  const lead = leads.find(l => l.id === req.params.id);
  if (!lead) return res.status(404).json({ error: 'not found' });
  const msg = lead.messages.find(m => m.id === req.body.msgId);
  if (!msg) return res.status(404).json({ error: 'message not found' });
  const result = await sendEmail(lead, msg);
  save.leads();
  if (result.ok) addLog('sent', `${msg.stage} approved & sent to ${lead.name}.`);
  else addLog('system', `Approval attempted for ${lead.name} — ${result.reason}`);
  res.json({ ok: result.ok, reason: result.reason, lead });
});

app.post('/api/leads/:id/reply', requireAdmin, (req, res) => {
  const lead = leads.find(l => l.id === req.params.id);
  if (!lead) return res.status(404).json({ error: 'not found' });
  lead.stage = 'Replied';
  lead.lastTouch = clock.day;
  save.leads();
  addLog('system', `${lead.name} replied — marked interested.`);
  res.json(lead);
});

app.post('/api/leads/:id/dead', requireAdmin, (req, res) => {
  const lead = leads.find(l => l.id === req.params.id);
  if (!lead) return res.status(404).json({ error: 'not found' });
  lead.stage = DEAD_STAGE;
  save.leads();
  addLog('system', `${lead.name} marked no response.`);
  res.json(lead);
});

app.post('/api/leads/:id/book', requireAdmin, (req, res) => {
  const lead = leads.find(l => l.id === req.params.id);
  if (!lead) return res.status(404).json({ error: 'not found' });
  lead.meetingSlot = req.body.slot;
  lead.stage = 'Meeting Booked';
  save.leads();
  addLog('booked', `Meeting booked with ${lead.name} — ${req.body.slot}.`);
  res.json(lead);
});

app.post('/api/advance-day', requireAdmin, async (req, res) => {
  await advanceDay();
  res.json({ ok: true, day: clock.day });
});

app.listen(PORT, () => {
  console.log(`Agent Frank backend running on port ${PORT} — day ${clock.day}`);
});
