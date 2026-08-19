require('dotenv').config();
const express = require('express');
const cors = require('cors');
const nodemailer = require('nodemailer');
const { v4: uuidv4 } = require('uuid');
const fs = require('fs');
const path = require('path');
const { createWhatsAppRouter } = require('./whatsapp');

const app = express();
const PORT = process.env.PORT || 3001;
const DB_FILE = path.join(__dirname, 'tickets.json');

app.use(cors({ origin: '*' }));
app.options('*', cors());
app.use(express.json());

// --- Simple JSON file database ---
function readTickets() {
  if (!fs.existsSync(DB_FILE)) return [];
  try { return JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch { return []; }
}
function writeTickets(tickets) {
  fs.writeFileSync(DB_FILE, JSON.stringify(tickets, null, 2));
}
function nextId(tickets) {
  const max = tickets.reduce((m, t) => {
    const n = parseInt((t.id || '').replace('TKT-', '')) || 0;
    return Math.max(m, n);
  }, 0);
  return 'TKT-' + String(max + 1).padStart(3, '0');
}

// --- Email transporter (cPanel SMTP) ---
const transporter = nodemailer.createTransport({
  host: process.env.EMAIL_HOST || 'mail.halcyonmhgh.com',
  port: parseInt(process.env.EMAIL_PORT || '465'),
  secure: true,
  auth: {
    user: process.env.EMAIL_USER,
    pass: process.env.EMAIL_PASS,
  },
  tls: {
    rejectUnauthorized: false,
  },
});

async function sendNotificationEmail(ticket) {
  if (!process.env.EMAIL_USER || !process.env.EMAIL_TO) return;
  const prioColors = { High: '#A32D2D', Medium: '#854F0B', Low: '#3B6D11' };
  const color = prioColors[ticket.priority] || '#333';
  try {
    await transporter.sendMail({
      from: `"Halcyon Ticketing" <${process.env.EMAIL_USER}>`,
      to: process.env.EMAIL_TO,
      subject: `[${ticket.id}] New ticket: ${ticket.title}`,
      html: `
        <div style="font-family:sans-serif;max-width:520px;margin:0 auto;border:1px solid #e5e5e5;border-radius:8px;overflow:hidden">
          <div style="background:#CC1818;padding:16px 20px">
            <h2 style="color:#fff;margin:0;font-size:16px">New ticket submitted — Halcyon MH</h2>
          </div>
          <div style="padding:20px">
            <p style="margin:0 0 4px;font-size:12px;color:#888">${ticket.id} · Submitted by ${ticket.submittedBy || 'Unknown'}</p>
            <h3 style="margin:0 0 16px;font-size:18px;color:#111">${ticket.title}</h3>
            <table style="width:100%;font-size:13px;border-collapse:collapse">
              <tr>
                <td style="padding:6px 0;color:#666;width:110px">Project</td>
                <td style="padding:6px 0;color:#111">${ticket.project || '—'}</td>
              </tr>
              <tr>
                <td style="padding:6px 0;color:#666">Priority</td>
                <td style="padding:6px 0"><span style="color:${color};font-weight:500">${ticket.priority}</span></td>
              </tr>
              <tr>
                <td style="padding:6px 0;color:#666">Due date</td>
                <td style="padding:6px 0;color:#111">${ticket.due || '—'}</td>
              </tr>
            </table>
            ${ticket.desc ? `<div style="margin-top:16px;padding:12px;background:#f9f9f9;border-radius:6px;font-size:13px;color:#333">${ticket.desc}</div>` : ''}
            <p style="margin:20px 0 0;font-size:12px;color:#aaa">Log in to your dashboard to manage this ticket.</p>
          </div>
        </div>
      `,
    });
  } catch (e) {
    console.error('Email error:', e.message);
  }
}

// --- Routes ---

// Public: submit a ticket
app.post('/api/tickets/submit', async (req, res) => {
  const { title, desc, project, priority, due, submittedBy, submitterEmail } = req.body;
  if (!title) return res.status(400).json({ error: 'Title is required' });
  const tickets = readTickets();
  const ticket = {
    id: nextId(tickets),
    title: title.trim(),
    desc: (desc || '').trim(),
    project: (project || '').trim(),
    priority: priority || 'Medium',
    status: 'To Do',
    due: due || '',
    submittedBy: (submittedBy || '').trim(),
    submitterEmail: (submitterEmail || '').trim(),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  tickets.unshift(ticket);
  writeTickets(tickets);
  await sendNotificationEmail(ticket);
  res.json({ success: true, ticket });
});

// Admin: get all tickets
app.get('/api/tickets', (req, res) => {
  const secret = req.headers['x-admin-secret'];
  if (secret !== process.env.ADMIN_SECRET) return res.status(401).json({ error: 'Unauthorized' });
  res.json(readTickets());
});

// Admin: update a ticket
app.patch('/api/tickets/:id', (req, res) => {
  const secret = req.headers['x-admin-secret'];
  if (secret !== process.env.ADMIN_SECRET) return res.status(401).json({ error: 'Unauthorized' });
  const tickets = readTickets();
  const idx = tickets.findIndex(t => t.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Not found' });
  tickets[idx] = { ...tickets[idx], ...req.body, updatedAt: new Date().toISOString() };
  writeTickets(tickets);
  res.json(tickets[idx]);
});

// Admin: delete a ticket
app.delete('/api/tickets/:id', (req, res) => {
  const secret = req.headers['x-admin-secret'];
  if (secret !== process.env.ADMIN_SECRET) return res.status(401).json({ error: 'Unauthorized' });
  let tickets = readTickets();
  const before = tickets.length;
  tickets = tickets.filter(t => t.id !== req.params.id);
  if (tickets.length === before) return res.status(404).json({ error: 'Not found' });
  writeTickets(tickets);
  res.json({ success: true });
});

// WhatsApp bot
const { router: whatsappRouter } = createWhatsAppRouter({
  readTickets,
  writeTickets,
  nextId,
  sendNotificationEmail,
});
app.use('/api/whatsapp', whatsappRouter);

// Health check
app.get('/api/health', (_, res) => res.json({ ok: true }));

app.listen(PORT, () => console.log(`Ticketing backend running on port ${PORT}`));
