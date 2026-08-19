const express = require('express');

// --- WhatsApp Cloud API (Meta) integration ---
// Lets people submit and check on tickets straight from a WhatsApp chat.
// Requires a Meta App with the WhatsApp product configured; see .env.example
// for the required environment variables.

const GRAPH_API_VERSION = 'v19.0';
const PRIORITIES = ['Low', 'Medium', 'High'];

// Per-phone-number conversation state. In-memory is fine here since it's a
// short-lived guided flow (a handful of messages), same trade-off the JSON
// ticket store already makes.
const conversations = new Map();

function menuText() {
  return (
    "Hi! I'm the Halcyon MH ticketing bot. What would you like to do?\n\n" +
    '1️⃣ Submit a new ticket\n' +
    '2️⃣ Check a ticket status\n\n' +
    'Reply with 1 or 2. You can type "menu" anytime to start over.'
  );
}

function createWhatsAppRouter({ readTickets, writeTickets, nextId, sendNotificationEmail }) {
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

  async function notifyAdmin(ticket) {
    if (!adminNumber) return;
    await sendWhatsAppMessage(
      adminNumber,
      `🎫 New ticket ${ticket.id}: ${ticket.title}\nPriority: ${ticket.priority}\nFrom: ${ticket.submittedBy || 'Unknown'}`
    );
  }

  async function handleMenu(from, text, reply) {
    if (text === '1') {
      conversations.set(from, { step: 'new_title', draft: {} });
      await reply('Got it — what should the ticket title be?');
      return;
    }
    if (text === '2') {
      conversations.set(from, { step: 'status_id', draft: {} });
      await reply('Sure — what\'s the ticket ID? (e.g. TKT-001)');
      return;
    }
    await reply(menuText());
  }

  async function handleMessage(from, rawText, profileName) {
    const reply = (msg) => sendWhatsAppMessage(from, msg);
    const text = (rawText || '').trim();
    const lower = text.toLowerCase();

    if (!text) return;

    if (lower === 'menu' || lower === 'cancel') {
      conversations.set(from, { step: 'menu', draft: {} });
      await reply(menuText());
      return;
    }

    const convo = conversations.get(from);

    if (!convo || convo.step === 'menu') {
      if (!convo) {
        conversations.set(from, { step: 'menu', draft: {} });
        await reply(menuText());
        return;
      }
      await handleMenu(from, text, reply);
      return;
    }

    if (convo.step === 'new_title') {
      convo.draft.title = text;
      convo.step = 'new_desc';
      await reply('Add a description, or reply "skip" to leave it blank.');
      return;
    }

    if (convo.step === 'new_desc') {
      convo.draft.desc = lower === 'skip' ? '' : text;
      convo.step = 'new_priority';
      await reply('What priority — Low, Medium, or High?');
      return;
    }

    if (convo.step === 'new_priority') {
      const match = PRIORITIES.find((p) => p.toLowerCase() === lower);
      if (!match) {
        await reply('Please reply with Low, Medium, or High.');
        return;
      }
      const tickets = readTickets();
      const ticket = {
        id: nextId(tickets),
        title: convo.draft.title.trim(),
        desc: (convo.draft.desc || '').trim(),
        project: '',
        priority: match,
        status: 'To Do',
        due: '',
        submittedBy: profileName || from,
        submitterEmail: '',
        submitterPhone: from,
        source: 'whatsapp',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      tickets.unshift(ticket);
      writeTickets(tickets);
      await sendNotificationEmail(ticket);
      await notifyAdmin(ticket);
      conversations.delete(from);
      await reply(`✅ Ticket ${ticket.id} created! We'll follow up soon.\n\nType "menu" to do something else.`);
      return;
    }

    if (convo.step === 'status_id') {
      const tickets = readTickets();
      const ticket = tickets.find((t) => (t.id || '').toLowerCase() === lower);
      conversations.delete(from);
      if (!ticket) {
        await reply(`I couldn't find a ticket with ID "${text}". Type "menu" to try again.`);
        return;
      }
      await reply(
        `${ticket.id}: ${ticket.title}\nStatus: ${ticket.status}\nPriority: ${ticket.priority}\n\nType "menu" for more options.`
      );
      return;
    }

    conversations.set(from, { step: 'menu', draft: {} });
    await reply(menuText());
  }

  // Webhook verification (Meta calls this once when you configure the webhook URL)
  router.get('/webhook', (req, res) => {
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];
    if (mode === 'subscribe' && token === verifyToken) {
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

      const from = message.from;
      const profileName = value.contacts?.[0]?.profile?.name;
      await handleMessage(from, message.text?.body, profileName);
    } catch (e) {
      console.error('WhatsApp webhook error:', e.message);
    }
  });

  return { router, sendWhatsAppMessage };
}

module.exports = { createWhatsAppRouter };
