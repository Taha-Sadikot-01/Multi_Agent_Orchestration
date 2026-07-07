import { GoogleGenerativeAI } from '@google/generative-ai';
import express, { Request, Response } from 'express';
import twilio from 'twilio';
import { OrchestrationClient } from '@orchestration/sdk-client';
import * as dotenv from 'dotenv';
import * as path from 'path';

dotenv.config({ path: path.join(process.cwd(), '.env') });

// ─── Config ──────────────────────────────────────────────────────────────────

const TWILIO_ACCOUNT_SID = process.env['TWILIO_ACCOUNT_SID'] ?? '';
const TWILIO_AUTH_TOKEN = process.env['TWILIO_AUTH_TOKEN'] ?? '';
const TWILIO_WHATSAPP_FROM = process.env['TWILIO_WHATSAPP_FROM'] ?? 'whatsapp:+14155238886';
const WHATSAPP_PORT = parseInt(process.env['WHATSAPP_PORT'] ?? '3000', 10);
const GOOGLE_API_KEY = process.env['GOOGLE_API_KEY'] ?? '';

if (!TWILIO_ACCOUNT_SID || !TWILIO_AUTH_TOKEN) {
  console.error('[WhatsAppAgent] ✗ TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN must be set in .env');
  process.exit(1);
}
if (!GOOGLE_API_KEY) {
  console.error('[WhatsAppAgent] ✗ GOOGLE_API_KEY must be set in .env');
  process.exit(1);
}

const genAI = new GoogleGenerativeAI(GOOGLE_API_KEY);
const twilioClient = twilio(TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN);

// ─── Orchestration Client ────────────────────────────────────────────────────
// The manifest is the agent's self-declaration: what events it emits and what
// instructions it can receive. The bus stores this and sends it to the
// orchestrator, which rebuilds its AI prompt dynamically — no orchestrator
// code changes are needed when this agent is added, removed, or updated.

const orchClient = new OrchestrationClient({
  agentId: 'whatsapp-agent',
  agentType: 'whatsapp',
  manifest: {
    version: '1.0.0',
    description:
      'Handles incoming WhatsApp messages via the Twilio sandbox. Generates and sends AI replies automatically. ' +
      'Maintains per-user conversation history (last 6 turns). Tracks the last contact number for orchestrator follow-ups.',
    events: [
      {
        name: 'whatsapp.received',
        description: 'A customer sent a WhatsApp message to the Twilio sandbox number.',
        schema: {
          from: 'string — sender WhatsApp number in Twilio format (e.g. whatsapp:+14155238886)',
          to:   'string — sandbox number that received the message',
          body: 'string — message text',
        },
      },
      {
        name: 'whatsapp.replied',
        description: 'The agent sent an AI-generated reply to the customer.',
        schema: {
          to:    'string — recipient WhatsApp number',
          reply: 'string — reply text sent',
        },
      },
      {
        name: 'whatsapp.followup_sent',
        description: 'The agent sent an orchestrator-triggered proactive follow-up message.',
        schema: {
          to:          'string — recipient WhatsApp number',
          message:     'string — message text sent',
          triggeredBy: 'string — always "orchestrator"',
        },
      },
      {
        name: 'whatsapp.alert_logged',
        description: 'The agent logged a human-review alert triggered by the orchestrator.',
        schema: {
          instruction: 'string — the alert description from the orchestrator',
        },
      },
    ],
    instructions: [
      {
        name: 'send_followup_message',
        description:
          'Proactively send a WhatsApp message to the last customer contact (or a specified number). ' +
          'Use when cross-channel coordination requires informing the WhatsApp user about something.',
        parameters: {
          message: {
            type: 'string',
            description: 'The message text to send to the customer (max 160 characters, friendly tone)',
            required: true,
          },
          to: {
            type: 'string',
            description:
              'WhatsApp number to send to in Twilio format (e.g. whatsapp:+14155238886). ' +
              'Omit to use the last known contact.',
          },
        },
      },
      {
        name: 'log_alert',
        description: 'Log a human-review alert for unusual WhatsApp activity.',
        parameters: {
          reason: {
            type: 'string',
            description: 'Explanation of why this alert was triggered (shown to the human operator)',
            required: true,
          },
        },
      },
    ],
  },
});

// ─── Conversation State ──────────────────────────────────────────────────────

// Tracks the last WhatsApp contact number so the orchestrator can target them
let lastContactNumber: string | null = null;

// Simple per-user conversation history for context (last 6 turns)
const conversationHistory = new Map<string, Array<{ role: 'user' | 'assistant'; content: string }>>();

function getHistory(from: string): Array<{ role: 'user' | 'assistant'; content: string }> {
  return conversationHistory.get(from) ?? [];
}

function addToHistory(from: string, role: 'user' | 'assistant', content: string): void {
  const history = getHistory(from);
  history.push({ role, content });
  // Keep last 6 messages to stay within token limits
  if (history.length > 6) history.splice(0, history.length - 6);
  conversationHistory.set(from, history);
}

// ─── AI Reply Generation ─────────────────────────────────────────────────────

async function generateReply(from: string, message: string): Promise<string> {
  const history = getHistory(from);

  const model = genAI.getGenerativeModel({
    model: 'gemini-2.5-flash',
    systemInstruction: `You are a friendly WhatsApp customer support agent.
Reply concisely and helpfully — 1 to 3 sentences max.
Be warm, conversational, and professional.
Do not use bullet points. Do not use emojis unless the customer does.
If you cannot help with something, say so politely and offer an alternative.`,
  });

  // Build Gemini chat history (role must be 'user' or 'model')
  const geminiHistory = history.map((h) => ({
    role: h.role === 'assistant' ? 'model' as const : 'user' as const,
    parts: [{ text: h.content }],
  }));

  const chat = model.startChat({ history: geminiHistory });
  const result = await chat.sendMessage(message);
  return result.response.text() || 'Sorry, I could not process your message.';
}

// ─── Twilio Send ─────────────────────────────────────────────────────────────

async function sendWhatsApp(to: string, body: string): Promise<void> {
  await twilioClient.messages.create({
    from: TWILIO_WHATSAPP_FROM,
    to,
    body,
  });
}

// ─── Express App ─────────────────────────────────────────────────────────────

const app = express();
app.use(express.urlencoded({ extended: false }));
app.use(express.json());

// Twilio sends a POST to this endpoint for every incoming WhatsApp message
app.post('/whatsapp/incoming', async (req: Request, res: Response) => {
  const from: string = req.body['From'] ?? '';
  const body: string = req.body['Body'] ?? '';
  const to: string = req.body['To'] ?? '';

  if (!from || !body) {
    res.set('Content-Type', 'text/xml');
    res.send('<Response></Response>');
    return;
  }

  console.log('\n' + '─'.repeat(50));
  console.log('💬  INCOMING WHATSAPP MESSAGE');
  console.log(`From    : ${from}`);
  console.log(`To      : ${to}`);
  console.log(`Message : ${body}`);
  console.log('─'.repeat(50));

  // Track contact for orchestrator use
  lastContactNumber = from;
  addToHistory(from, 'user', body);

  // Emit received event
  orchClient.emit('whatsapp.received', {
    from,
    to,
    body,
  });

  // Respond to Twilio immediately (prevents timeout)
  // We send our reply via Twilio API, not TwiML
  res.set('Content-Type', 'text/xml');
  res.send('<Response></Response>');

  // Generate and send AI reply asynchronously
  try {
    console.log('[WhatsAppAgent] Generating AI reply...');
    const reply = await generateReply(from, body);
    console.log(`[WhatsAppAgent] AI Reply: ${reply}`);

    await sendWhatsApp(from, reply);
    console.log(`[WhatsAppAgent] ✓ Reply sent to ${from}\n`);

    // Store in history
    addToHistory(from, 'assistant', reply);

    // Emit reply event
    orchClient.emit('whatsapp.replied', {
      to: from,
      reply,
    });
  } catch (err) {
    const e = err as Error;
    console.error('[WhatsAppAgent] Failed to send reply:', e.message);
  }
});

// Health check
app.get('/health', (_req: Request, res: Response) => {
  res.json({
    status: 'ok',
    agent: 'whatsapp-agent',
    lastContact: lastContactNumber,
    uptime: process.uptime(),
  });
});

// ─── Orchestrator Instruction Handler ────────────────────────────────────────

orchClient.onInstruction(async (msg) => {
  const instruction = msg.payload['instruction'] as string ?? '';
  const type = msg.payload['type'] as string ?? '';
  const message = msg.payload['message'] as string ?? '';

  console.log('\n[WhatsAppAgent] 📋 Instruction from Orchestrator:');
  console.log(`  Instruction: ${instruction}`);
  console.log(`  Type       : ${type}`);
  console.log(`  Message    : ${message}`);

  if (type === 'send_followup_message' && message) {
    // Use the explicitly specified target, or fall back to last contact
    const to = (msg.payload['to'] as string) || lastContactNumber;

    if (!to) {
      console.warn('[WhatsAppAgent] No target number available for follow-up. Skipping.');
      return;
    }

    try {
      await sendWhatsApp(to, message);
      console.log(`[WhatsAppAgent] ✓ Orchestrator follow-up sent to ${to}`);
      orchClient.emit('whatsapp.followup_sent', { to, message, triggeredBy: 'orchestrator' });
    } catch (err) {
      const e = err as Error;
      console.error('[WhatsAppAgent] Failed to send orchestrator message:', e.message);
    }
  } else if (type === 'log_alert') {
    console.warn(`[WhatsAppAgent] 🔔 ALERT from Orchestrator: ${instruction}`);
    orchClient.emit('whatsapp.alert_logged', { instruction });
  } else {
    console.log('[WhatsAppAgent] Instruction logged. No automated action for this type.');
  }
});

// ─── Boot ────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  console.log('');
  console.log('╔══════════════════════════════════════════╗');
  console.log('║     WhatsApp Agent (Twilio Sandbox)       ║');
  console.log(`║     From: ${TWILIO_WHATSAPP_FROM.padEnd(31)}║`);
  console.log('╚══════════════════════════════════════════╝');
  console.log('');

  // Connect to orchestration bus
  await orchClient.connect();

  // Start Express webhook server
  app.listen(WHATSAPP_PORT, () => {
    console.log(`[WhatsAppAgent] ✓ Webhook server running on http://localhost:${WHATSAPP_PORT}`);
    console.log(`[WhatsAppAgent]   Webhook endpoint: http://localhost:${WHATSAPP_PORT}/whatsapp/incoming`);
    console.log('');
    console.log('[WhatsAppAgent] ⚠ TWILIO SETUP REQUIRED:');
    console.log('  1. Run: ngrok http ' + WHATSAPP_PORT);
    console.log('  2. Copy the https:// URL ngrok gives you');
    console.log('  3. Go to Twilio Console → Messaging → Try it out → WhatsApp');
    console.log('  4. Set the "When a message comes in" webhook to:');
    console.log('     https://YOUR-NGROK-URL/whatsapp/incoming');
    console.log('  5. Send any WhatsApp message to the sandbox number to test\n');
  });
}

main().catch((err) => {
  console.error('[WhatsAppAgent] Fatal error:', err);
  process.exit(1);
});
