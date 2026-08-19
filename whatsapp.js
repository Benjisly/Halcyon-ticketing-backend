const fs = require('fs');
const path = require('path');
const express = require('express');
const ExcelJS = require('exceljs');

// --- WhatsApp Cloud API (Meta) integration ---
// Lets field techs log a completed/incomplete repair job straight from a
// WhatsApp chat. Each submission is appended as a row to jobs.xlsx on the
// server. Requires a Meta App with the WhatsApp product configured; see
// .env.example for the required environment variables.
// This is independent of the /api/tickets/* system elsewhere in this repo.

const GRAPH_API_VERSION = 'v19.0';
const JOBS_FILE = path.join(__dirname, 'jobs.xlsx');
const SHEET_NAME = 'Jobs';
const HEADERS = [
  'Name',
  'Repair Status',
  'Location/Customer',
  'Model Number',
  'Serial Number',
  'Scope of Work',
  'Job Done',
  'Submitted At',
];

// Per-phone-number conversation state. In-memory is fine here since it's a
// short-lived guided flow (a handful of messages).
const conversations = new Map();

// Serializes writes to jobs.xlsx so two messages arriving close together
// can't clobber each other's rows.
let writeQueue = Promise.resolve();

function greeting() {
  return "Hi! I'm the Halcyon MH job log bot. Let's log a repair job.\n\nWhat's your name?";
}

async function appendJobRow(row) {
  writeQueue = writeQueue.then(async () => {
    const workbook = new ExcelJS.Workbook();
    let sheet;
    if (fs.existsSync(JOBS_FILE)) {
      await workbook.xlsx.readFile(JOBS_FILE);
      sheet = workbook.getWorksheet(SHEET_NAME) || workbook.addWorksheet(SHEET_NAME);
      if (sheet.rowCount === 0) sheet.addRow(HEADERS);
    } else {
      sheet = workbook.addWorksheet(SHEET_NAME);
      sheet.addRow(HEADERS);
    }
    sheet.addRow(row);
    await workbook.xlsx.writeFile(JOBS_FILE);
  });
  return writeQueue;
}

function createWhatsAppRouter() {
  const router = express.Router();

  const token = process.env.WHATSAPP_TOKEN;
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  const verifyToken = process.env.WHATSAPP_VERIFY_TOKEN;
  const adminNumber = process.env.WHATSAPP_ADMIN_NUMBER;

  async function sendWhatsAppMessage(to, body) {
    if (!token || !phoneNumberId) return;
    try {
      const res = await fetch(
        `https://graph.facebook.com/${GRAPH_API_VERSION}/${phoneNumberId}/messages`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            messaging_product: 'whatsapp',
            to,
            type: 'text',
            text: { body },
          }),
        }
      );
      if (!res.ok) {
        console.error('WhatsApp send error:', res.status, await res.text());
      }
    } catch (e) {
      console.error('WhatsApp send error:', e.message);
    }
  }

  async function notifyAdmin(job) {
    if (!adminNumber) return;
    await sendWhatsAppMessage(
      adminNumber,
      `🔧 Job logged by ${job.name}\n${job.status} — ${job.location}\nModel: ${job.model || '—'} / Serial: ${job.serial || '—'}`
    );
  }

  async function handleMessage(from, rawText) {
    const reply = (msg) => sendWhatsAppMessage(from, msg);
    const text = (rawText || '').trim();
    const lower = text.toLowerCase();

    if (!text) return;

    if (lower === 'menu' || lower === 'cancel') {
      conversations.set(from, { step: 'name', draft: {} });
      await reply(greeting());
      return;
    }

    let convo = conversations.get(from);
    if (!convo) {
      convo = { step: 'name', draft: {} };
      conversations.set(from, convo);
      await reply(greeting());
      return;
    }

    if (convo.step === 'name') {
      convo.draft.name = text;
      convo.step = 'status';
      await reply('Was the repair completed? Reply 1 for Completed, or 2 for Not Completed.');
      return;
    }

    if (convo.step === 'status') {
      let status;
      if (text === '1' || lower === 'completed') status = 'Completed';
      else if (text === '2' || lower === 'not completed' || lower === 'incomplete') status = 'Not Completed';
      if (!status) {
        await reply('Please reply 1 for Completed, or 2 for Not Completed.');
        return;
      }
      convo.draft.status = status;
      convo.step = 'location';
      await reply("What's the location or customer name?");
      return;
    }

    if (convo.step === 'location') {
      convo.draft.location = text;
      convo.step = 'model';
      await reply('Model number? Reply "skip" if not applicable.');
      return;
    }

    if (convo.step === 'model') {
      convo.draft.model = lower === 'skip' ? '' : text;
      convo.step = 'serial';
      await reply('Serial number? Reply "skip" if not applicable.');
      return;
    }

    if (convo.step === 'serial') {
      convo.draft.serial = lower === 'skip' ? '' : text;
      convo.step = 'scope';
      await reply("What's the scope of work?");
      return;
    }

    if (convo.step === 'scope') {
      convo.draft.scope = text;
      convo.step = 'job_done';
      await reply('Finally, describe the job that was done.');
      return;
    }

    if (convo.step === 'job_done') {
      convo.draft.jobDone = text;
      const job = convo.draft;
      await appendJobRow([
        job.name,
        job.status,
        job.location,
        job.model,
        job.serial,
        job.scope,
        job.jobDone,
        new Date().toISOString(),
      ]);
      await notifyAdmin(job);
      conversations.delete(from);
      await reply('✅ Job logged. Type "menu" to log another job.');
      return;
    }

    conversations.set(from, { step: 'name', draft: {} });
    await reply(greeting());
  }

  // Webhook verification (Meta calls this once when you configure the webhook URL)
  router.get('/webhook', (req, res) => {
    const mode = req.query['hub.mode'];
    const challengeToken = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];
    if (mode === 'subscribe' && challengeToken === verifyToken) {
      return res.status(200).send(challenge);
    }
    res.sendStatus(403);
  });

  // Incoming messages
  router.post('/webhook', async (req, res) => {
    // Always ack immediately — WhatsApp retries aggressively on non-2xx/timeout.
    res.sendStatus(200);
    try {
      const entry = req.body.entry?.[0];
      const change = entry?.changes?.[0];
      const value = change?.value;
      const message = value?.messages?.[0];
      if (!message || message.type !== 'text') return;

      await handleMessage(message.from, message.text?.body);
    } catch (e) {
      console.error('WhatsApp webhook error:', e.message);
    }
  });

  // Admin: download the logged jobs as an .xlsx file
  router.get('/jobs.xlsx', (req, res) => {
    const secret = req.headers['x-admin-secret'];
    if (secret !== process.env.ADMIN_SECRET) return res.status(401).json({ error: 'Unauthorized' });
    if (!fs.existsSync(JOBS_FILE)) return res.status(404).json({ error: 'No jobs logged yet' });
    res.download(JOBS_FILE, 'jobs.xlsx');
  });

  return { router, sendWhatsAppMessage };
}

module.exports = { createWhatsAppRouter };
