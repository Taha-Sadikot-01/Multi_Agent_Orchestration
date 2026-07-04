# Orchestration Hub — Updated Build Plan

> **Status:** Awaiting confirmation before build starts.

---

## What We're Building

A local multi-agent orchestration system with three independently running processes:

1. **Event Bus** — WebSocket server, the backbone connecting everything
2. **Central Orchestrator** — AI brain that watches all agents and sends cross-agent instructions
3. **Email Agent** — Monitors your Gmail via IMAP, generates AI draft replies, shows them in console
4. **WhatsApp Agent** — Twilio Sandbox HTTP server, receives WhatsApp messages, generates AI replies, sends them back

---

## Project Structure

```
orchestration-solution/
├── packages/
│   ├── sdk-client/           ← tiny OrchestrationClient class (~60 lines)
│   │   └── src/index.ts      ← emit(event) + onInstruction(handler)
│   ├── event-bus/            ← WebSocket server + agent registry
│   │   └── src/index.ts      ← ws server on port 8765
│   └── central-orchestrator/ ← Claude API analysis + action executor
│       └── src/index.ts
├── agents/
│   ├── email-agent/          ← Gmail IMAP poller + Claude draft
│   │   └── src/index.ts
│   └── whatsapp-agent/       ← Twilio webhook server + Claude reply + send
│       └── src/index.ts
├── .env.example              ← template for all credentials
├── rules.yaml                ← orchestrator behavior rules
├── package.json              ← npm workspaces root
└── tsconfig.base.json
```

---

## How Each Piece Works

### SDK Client (`packages/sdk-client`)
A tiny TypeScript class installed as a local package into each agent:
```ts
const client = new OrchestrationClient({ agentId: 'email-agent', agentType: 'email' });
await client.connect();
client.emit({ type: 'email.received', payload: { from, subject, aiDraft } });
client.onInstruction((instruction) => { /* handle command from orchestrator */ });
```
No framework dependency — works in any Node.js process.

---

### Event Bus (`packages/event-bus`)
- WebSocket server on `ws://localhost:8765`
- Maintains a live registry of connected agents
- Broadcasts events from any agent to the orchestrator
- Routes instructions from orchestrator back to the target agent by `agentId`
- Logs every message to `events.db` (SQLite)

**Message schema:**
```ts
{
  type: 'event' | 'instruction' | 'heartbeat',
  agentId: string,        // who sent it
  agentType: string,      // 'email' | 'whatsapp' | etc.
  targetAgentId?: string, // for instructions — who to deliver to
  timestamp: string,
  payload: any
}
```

---

### Email Agent (`agents/email-agent`)
- Polls Gmail IMAP every 30 seconds for new unread emails
- For each new email: calls Claude API with the email content → generates a draft reply
- Prints the draft reply to console (does NOT send)
- Emits `email.received` event to the bus with: sender, subject, body snippet, AI draft

**Credentials needed (goes in `.env`):**
```
GMAIL_ADDRESS=you@gmail.com
GMAIL_APP_PASSWORD=xxxx xxxx xxxx xxxx
```

---

### WhatsApp Agent (`agents/whatsapp-agent`)
- Runs an Express HTTP server on port 3000
- Twilio Sandbox is configured to POST incoming WhatsApp messages to your public webhook URL
- For each message: calls Claude API → generates a reply → sends it via Twilio WhatsApp API
- Emits `whatsapp.received` + `whatsapp.replied` events to the bus

**Credentials needed (goes in `.env`):**
```
TWILIO_ACCOUNT_SID=ACxxxxxxxx
TWILIO_AUTH_TOKEN=xxxxxxxx
TWILIO_WHATSAPP_FROM=whatsapp:+14155238886   ← Twilio sandbox number
PORT=3000
```

**One-time Twilio setup (you do this manually):**
1. Go to Twilio Console → Messaging → Try it out → Send a WhatsApp message
2. Join the sandbox by texting the join code to +1 415 523 8886
3. Set the webhook URL to `https://YOUR-NGROK-URL/whatsapp/incoming`
4. Run `ngrok http 3000` to get your public URL

---

### Central Orchestrator (`packages/central-orchestrator`)
- Connects to the bus and receives ALL events from ALL agents
- Maintains a rolling event log (last 50 events across all agents)
- Every time a new event arrives, feeds the full event log to Claude API with a system prompt that says: *"You are an orchestrator. Analyze the cross-agent activity and decide if any instruction should be sent to any agent."*
- If Claude decides to act, the orchestrator sends an `instruction` message back through the bus to the target agent

**Rules config (`rules.yaml`):**
```yaml
orchestrator:
  analysis_window: 50          # how many events to include in Claude's context
  min_confidence: 0.7          # threshold before acting
  scenarios:
    - name: cross_channel_customer
      description: >
        If the same sender appears in both email and WhatsApp within 30 minutes,
        instruct the WhatsApp agent to acknowledge that their email was also received.
    - name: email_escalation
      description: >
        If the email agent drafts a reply containing words like "urgent" or "refund",
        instruct the WhatsApp agent to proactively reach out to that sender if their
        WhatsApp number is known.
```

---

## Demo Scenario (to see the orchestrator work)

This is the scenario we'll run to prove cross-agent intelligence:

1. **You send an email** to your Gmail from another account (e.g. `customer@example.com`)
2. **Email agent picks it up** → generates AI draft → emits event
3. **Orchestrator sees the event** — notes the sender
4. **You send a WhatsApp message** from your phone via Twilio Sandbox (simulating the same customer)
5. **WhatsApp agent replies** → emits event
6. **Orchestrator now sees both events** — it detects the cross-channel pattern
7. **Orchestrator sends instruction** to WhatsApp agent: *"Also mention this customer's email was received"*
8. **WhatsApp agent** receives instruction → sends a follow-up WhatsApp message acknowledging the email

This proves the full loop: event in → cross-agent AI analysis → instruction out → agent acts.

---

## How to Run (4 terminals)

```bash
# Terminal 1 — start the event bus first
npm run bus

# Terminal 2 — start the central orchestrator
npm run orchestrator

# Terminal 3 — start the email agent
npm run email-agent

# Terminal 4 — start the WhatsApp agent
# (also run ngrok http 3000 and set webhook in Twilio console)
npm run whatsapp-agent
```

---

## Credentials You'll Need to Provide Before Build

| What | Where to get it |
|---|---|
| Gmail address + App Password | Google Account → Security → 2-Step → App Passwords |
| Twilio Account SID + Auth Token | console.twilio.com → Account Info |
| Twilio Sandbox WhatsApp number | Twilio → Messaging → Try it out → WhatsApp |
| Anthropic API Key | console.anthropic.com |
| ngrok (to expose localhost) | ngrok.com — free tier works |

---

## Tech Stack

| Layer | Package |
|---|---|
| Language | TypeScript (ESM) |
| WebSocket bus | `ws` |
| Email (IMAP) | `imap-simple` + `mailparser` |
| Email (SMTP) | `nodemailer` (ready for later) |
| WhatsApp | `twilio` SDK + `express` |
| AI analysis | `@anthropic-ai/sdk` |
| Event log | `better-sqlite3` |
| Config | `dotenv` + `js-yaml` |
| Monorepo | npm workspaces |

---

*Confirm and I will build the full system.*
