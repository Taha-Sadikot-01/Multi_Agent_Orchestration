import { GoogleGenerativeAI } from '@google/generative-ai';
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import { OrchestrationClient } from '@orchestration/sdk-client';
import * as dotenv from 'dotenv';
import * as path from 'path';

dotenv.config({ path: path.join(process.cwd(), '.env') });

// ─── Config ──────────────────────────────────────────────────────────────────

const GMAIL_ADDRESS = process.env['GMAIL_ADDRESS'] ?? '';
const GMAIL_APP_PASSWORD = process.env['GMAIL_APP_PASSWORD'] ?? '';
const POLL_INTERVAL = parseInt(process.env['EMAIL_POLL_INTERVAL'] ?? '30000', 10);
const GOOGLE_API_KEY = process.env['GOOGLE_API_KEY'] ?? '';

if (!GMAIL_ADDRESS || !GMAIL_APP_PASSWORD) {
  console.error('[EmailAgent] ✗ GMAIL_ADDRESS and GMAIL_APP_PASSWORD must be set in .env');
  process.exit(1);
}
if (!GOOGLE_API_KEY) {
  console.error('[EmailAgent] ✗ GOOGLE_API_KEY must be set in .env');
  process.exit(1);
}

const genAI = new GoogleGenerativeAI(GOOGLE_API_KEY);

// ─── Orchestration Client ────────────────────────────────────────────────────
// The manifest is the agent's self-declaration: what events it emits and what
// instructions it can receive. The bus stores this and sends it to the
// orchestrator, which rebuilds its AI prompt dynamically — no orchestrator
// code changes are needed when this agent is added, removed, or updated.

const orchClient = new OrchestrationClient({
  agentId: 'email-agent',
  agentType: 'email',
  manifest: {
    version: '1.0.0',
    description:
      'Monitors Gmail Primary inbox via IMAP. Generates AI draft replies shown in the console (not sent). ' +
      'Polls at a configurable interval and skips non-Primary categories (Promotions, Social, Updates, Forums).',
    events: [
      {
        name: 'email.received',
        description: 'A new email arrived in the Gmail Primary inbox and an AI draft reply was generated.',
        schema: {
          from:        'string — sender name and address',
          subject:     'string — email subject line',
          bodyPreview: 'string — first 300 characters of the email body',
          aiDraft:     'string — AI-generated draft reply (not sent to sender)',
          uid:         'number — IMAP UID of the message (monotonically increasing)',
        },
      },
    ],
    instructions: [
      {
        name: 'log_alert',
        description: 'Log a human-review alert to the console for unusual or high-priority email activity.',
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

// ─── Types ───────────────────────────────────────────────────────────────────

interface EmailData {
  uid: number;
  from: string;
  subject: string;
  body: string;
  date: string;
}

// ─── UID Tracking ─────────────────────────────────────────────────────────────
// Stores the next UID to check. Initialised on startup to uidNext (the UID
// Gmail will assign to the very next incoming message), so we skip everything
// already in the inbox and only react to new arrivals.

let watchFromUid = 0;

// ─── IMAP Client Factory ─────────────────────────────────────────────────────

function createImapClient(): ImapFlow {
  return new ImapFlow({
    host: 'imap.gmail.com',
    port: 993,
    secure: true,
    auth: {
      user: GMAIL_ADDRESS,
      pass: GMAIL_APP_PASSWORD,
    },
    logger: false,
  });
}

// ─── Primary Category Filter ─────────────────────────────────────────────────
// Gmail exposes category tabs as IMAP labels via the X-GM-LABELS extension.
// Non-primary categories contain keywords like "promotions", "social", etc.
// If the server returns no labels at all, we treat the email as Primary.

const NON_PRIMARY_KEYWORDS = ['promotions', 'social', 'updates', 'forums'];

function isNonPrimaryCategory(labels: Set<string>): boolean {
  if (labels.size === 0) return false; // no label info → assume Primary
  const flat = [...labels].map((l) => l.toLowerCase()).join(' ');
  return NON_PRIMARY_KEYWORDS.some((kw) => flat.includes(kw));
}

// ─── Startup: get the current uidNext ────────────────────────────────────────
// uidNext = the UID Gmail will assign to the NEXT email that arrives.
// Any email already in the inbox has UID < uidNext, so searching uidNext:*
// on the first poll returns nothing — we only react when new mail arrives.

async function initWatchUid(): Promise<void> {
  const client = createImapClient();
  try {
    await client.connect();
    const status = await client.status('INBOX', { uidNext: true });
    await client.logout();

    watchFromUid = status.uidNext ?? 1;
    console.log(`[EmailAgent] ✓ Inbox baseline set — watching from UID ${watchFromUid}`);
    console.log(`[EmailAgent]   Any email with UID < ${watchFromUid} (already in inbox) will be ignored.`);
  } catch (err) {
    const e = err as Error;
    console.error('[EmailAgent] Could not read initial UID, defaulting to 1:', e.message);
    watchFromUid = 1;
  }
}

// ─── IMAP Fetch: Primary-only, UID-gated ─────────────────────────────────────

async function fetchNewPrimaryEmails(): Promise<EmailData[]> {
  const client = createImapClient();
  const emails: EmailData[] = [];

  try {
    await client.connect();
    const lock = await client.getMailboxLock('INBOX');

    try {
      // Only request UIDs >= watchFromUid — this is the key guard
      const uids = await client.search(
        { uid: `${watchFromUid}:*` },
        { uid: true }
      );

      if (uids.length === 0) {
        return emails;
      }

      console.log(`[EmailAgent] ${uids.length} new message(s) found (UID >= ${watchFromUid})`);

      let maxUidSeen = watchFromUid;

      for (const uid of uids) {
        maxUidSeen = Math.max(maxUidSeen, uid);

        // Fetch Gmail labels + raw source in one IMAP round-trip
        const msg = await client.fetchOne(
          uid.toString(),
          { labels: true, source: true },
          { uid: true }
        );

        if (!msg?.source) continue;

        // ── Primary filter ────────────────────────────────────
        const labels: Set<string> = (msg as unknown as { labels?: Set<string> }).labels ?? new Set();

        if (isNonPrimaryCategory(labels)) {
          const cats = [...labels].filter((l) =>
            NON_PRIMARY_KEYWORDS.some((kw) => l.toLowerCase().includes(kw))
          );
          console.log(`[EmailAgent] ↷ Skipping UID ${uid} — not Primary (${cats.join(', ')})`);
          continue;
        }

        // ── Parse ─────────────────────────────────────────────
        const parsed = await simpleParser(msg.source);

        emails.push({
          uid,
          from: parsed.from?.text ?? 'Unknown Sender',
          subject: parsed.subject ?? '(No Subject)',
          body: parsed.text ?? parsed.html?.replace(/<[^>]*>/g, '') ?? '',
          date: parsed.date?.toISOString() ?? new Date().toISOString(),
        });
      }

      // Advance the watch cursor past everything we've seen this poll,
      // whether we processed the email or not — avoids re-checking them.
      watchFromUid = maxUidSeen + 1;
      console.log(`[EmailAgent] Watch cursor advanced to UID ${watchFromUid}`);

    } finally {
      lock.release();
    }

    await client.logout();
  } catch (err) {
    const e = err as Error;
    console.error('[EmailAgent] IMAP error:', e.message);
    try { await client.logout(); } catch { /* ignore */ }
  }

  return emails;
}

// ─── AI Draft Generation ─────────────────────────────────────────────────────

async function generateDraftReply(email: EmailData): Promise<string> {
  const model = genAI.getGenerativeModel({
    model: 'gemini-2.5-flash',
    systemInstruction: `You are a professional customer service representative.
Write a helpful, friendly, and concise email reply.
Keep the reply under 120 words. Do not use placeholders like [Your Name].
Sign off simply as "Support Team".`,
  });

  const result = await model.generateContent(
    `Write a reply to this email:\n\nFrom: ${email.from}\nSubject: ${email.subject}\n\nBody:\n${email.body.substring(0, 800)}`
  );

  return result.response.text();
}

// ─── Poll Cycle ───────────────────────────────────────────────────────────────

async function processEmails(): Promise<void> {
  console.log(`\n[EmailAgent] Polling... (watching UIDs >= ${watchFromUid})`);

  let emails: EmailData[];
  try {
    emails = await fetchNewPrimaryEmails();
  } catch (err) {
    const e = err as Error;
    console.error('[EmailAgent] Poll failed:', e.message);
    return;
  }

  if (emails.length === 0) {
    console.log('[EmailAgent] No new Primary emails.');
    return;
  }

  for (const email of emails) {
    const divider = '═'.repeat(60);
    console.log('\n' + divider);
    console.log('📧  NEW PRIMARY EMAIL  (UID: ' + email.uid + ')');
    console.log(divider);
    console.log(`From    : ${email.from}`);
    console.log(`Subject : ${email.subject}`);
    console.log(`Date    : ${email.date}`);
    console.log(`\nBody preview:\n${email.body.substring(0, 300).trim()}`);

    console.log('\n[EmailAgent] Generating AI draft reply...');
    let draft: string;
    try {
      draft = await generateDraftReply(email);
    } catch (err) {
      const e = err as Error;
      console.error('[EmailAgent] Draft generation failed:', e.message);
      draft = '(Draft generation failed)';
    }

    console.log('\n--- AI DRAFT REPLY (not sent) ---');
    console.log(draft);
    console.log('--- END DRAFT ---\n');

    orchClient.emit('email.received', {
      from: email.from,
      subject: email.subject,
      bodyPreview: email.body.substring(0, 300),
      aiDraft: draft,
      uid: email.uid,
    });
  }
}

// ─── Boot ────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  console.log('');
  console.log('╔══════════════════════════════════════════╗');
  console.log('║        Email Agent (Gmail IMAP)           ║');
  console.log(`║        Account : ${GMAIL_ADDRESS.padEnd(23)}║`);
  console.log(`║        Interval: every ${(POLL_INTERVAL / 1000)}s               ║`);
  console.log(`║        Filter  : Primary inbox only       ║`);
  console.log('╚══════════════════════════════════════════╝');
  console.log('');

  // Step 1: connect to the orchestration bus
  await orchClient.connect();

  // Step 2: snapshot the current inbox UID watermark before starting to poll
  await initWatchUid();

  // Step 3: handle orchestrator instructions
  orchClient.onInstruction((msg) => {
    const instruction = msg.payload['instruction'] as string ?? '';
    const type = msg.payload['type'] as string ?? 'unknown';
    console.log(`\n[EmailAgent] 📋 Instruction from Orchestrator:`);
    console.log(`  Type       : ${type}`);
    console.log(`  Instruction: ${instruction}`);
  });

  // Step 4: start polling (first poll fires immediately after init)
  await processEmails();
  setInterval(processEmails, POLL_INTERVAL);

  console.log(`\n[EmailAgent] Running. Polls every ${POLL_INTERVAL / 1000}s.\n`);
}

main().catch((err) => {
  console.error('[EmailAgent] Fatal error:', err);
  process.exit(1);
});
