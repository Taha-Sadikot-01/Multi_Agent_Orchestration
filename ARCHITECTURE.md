# Orchestration System — Communication Architecture

## Table of Contents

1. [Overview](#1-overview)
2. [Components](#2-components)
3. [The Message Protocol](#3-the-message-protocol)
4. [All Message Types](#4-all-message-types)
5. [Startup Sequence — Step by Step](#5-startup-sequence--step-by-step)
6. [Runtime Flow — Agent to Orchestrator](#6-runtime-flow--agent-to-orchestrator)
7. [Runtime Flow — Orchestrator to Agent (Instruction)](#7-runtime-flow--orchestrator-to-agent-instruction)
8. [The Capability Registry — How Discovery Works](#8-the-capability-registry--how-discovery-works)
9. [How the AI Prompt Is Built Dynamically](#9-how-the-ai-prompt-is-built-dynamically)
10. [Instruction Schema Validation](#10-instruction-schema-validation)
11. [The Orchestrator's Two Analysis Loops](#11-the-orchestrators-two-analysis-loops)
12. [Adding a New Agent — Zero Orchestrator Changes](#12-adding-a-new-agent--zero-orchestrator-changes)
13. [Full Message Reference](#13-full-message-reference)
14. [Data Flow Diagram](#14-data-flow-diagram)

---

## 1. Overview

The system is a **local multi-agent AI orchestration hub**. Multiple specialized agents run independently in separate terminals. A central orchestrator — which has no direct connection to any external service — monitors all agent activity and issues AI-driven coordination instructions.

All communication flows through a **single WebSocket Event Bus** running on `ws://localhost:8765`. No agent ever talks directly to another agent. All messages pass through the bus, which handles routing.

```
email-agent ─────────────────────────────────────► Event Bus (ws://localhost:8765)
                                                          │
whatsapp-agent ──────────────────────────────────────────┤
                                                          │
central-orchestrator ◄────────────────────────────────────
```

The bus is the only server. Every other process is a WebSocket client.

---

## 2. Components

| Component | Role | Network |
|---|---|---|
| **Event Bus** | Routes messages, stores capability registry, logs all events | WS server on `:8765` |
| **SDK Client** | Embedded library inside each agent — handles connect, register, manifest send, emit, receive instructions | WS client |
| **Email Agent** | Polls Gmail via IMAP, generates AI drafts, emits events | WS client via SDK |
| **WhatsApp Agent** | Receives Twilio webhooks, sends AI replies, handles instructions | WS client via SDK + HTTP server on `:3000` |
| **Central Orchestrator** | Periodic + reactive AI analysis loop, dispatches instructions | Raw WS client |

The orchestrator uses a raw WebSocket (not the SDK) because it has special needs: it receives all events rather than just its own instructions, and it handles the `registry_updated` message type that only the orchestrator cares about.

---

## 3. The Message Protocol

Every message on the bus — in every direction — is a JSON object with this shape:

```json
{
  "type": "<message type>",
  "agentId": "<sender's agent ID>",
  "agentType": "<sender's agent type>",
  "targetAgentId": "<optional: recipient agent ID>",
  "timestamp": "2026-07-07T12:00:00.000Z",
  "payload": { }
}
```

| Field | Required | Description |
|---|---|---|
| `type` | Always | One of: `register`, `manifest`, `event`, `instruction`, `registry_updated` |
| `agentId` | Always | Unique identifier of the sender (e.g. `"email-agent"`, `"central-orchestrator"`) |
| `agentType` | Always | Category of the sender (e.g. `"email"`, `"whatsapp"`, `"orchestrator"`, `"bus"`) |
| `targetAgentId` | Instructions only | Which agent should receive this instruction |
| `timestamp` | Always | ISO-8601 UTC timestamp of when the message was created |
| `payload` | Always | Message-specific data (see per-type documentation below) |

All messages are serialized as UTF-8 JSON strings over the WebSocket connection. The bus never modifies message content — it only routes and logs.

---

## 4. All Message Types

There are six message types in the protocol:

### `register`
**Direction:** Agent → Bus  
**When:** Immediately after the WebSocket connection opens  
**Purpose:** Establishes the agent's slot in the bus's connection registry so messages can be routed to it

```json
{
  "type": "register",
  "agentId": "whatsapp-agent",
  "agentType": "whatsapp",
  "timestamp": "2026-07-07T12:00:00.000Z",
  "payload": {}
}
```

The bus stores: `agentId → { ws: WebSocket, agentId, agentType, connectedAt }`. This is what allows the bus to look up a WebSocket connection by agent name when routing instructions.

---

### `manifest`
**Direction:** Agent → Bus  
**When:** Immediately after `register` (same connection open event)  
**Purpose:** Publishes the agent's capability declaration — what events it emits and what instructions it accepts

```json
{
  "type": "manifest",
  "agentId": "whatsapp-agent",
  "agentType": "whatsapp",
  "timestamp": "2026-07-07T12:00:00.000Z",
  "payload": {
    "manifest": {
      "agentId": "whatsapp-agent",
      "agentType": "whatsapp",
      "version": "1.0.0",
      "description": "Handles WhatsApp messages via Twilio sandbox...",
      "events": [
        {
          "name": "whatsapp.received",
          "description": "A customer sent a WhatsApp message",
          "schema": {
            "from": "string — sender WhatsApp number",
            "to": "string — sandbox number",
            "body": "string — message text"
          }
        }
      ],
      "instructions": [
        {
          "name": "send_followup_message",
          "description": "Proactively send a message to the last contact",
          "parameters": {
            "message": { "type": "string", "description": "Message text", "required": true },
            "to": { "type": "string", "description": "WhatsApp number. Omit to use last contact." }
          }
        }
      ]
    }
  }
}
```

When the bus receives this, it: (1) stores the manifest in its `manifests` map, (2) immediately sends a `registry_updated` message to the orchestrator.

---

### `event`
**Direction:** Agent → Bus → Orchestrator  
**When:** Any time something noteworthy happens inside an agent  
**Purpose:** Tells the orchestrator what the agent just did or observed

```json
{
  "type": "event",
  "agentId": "email-agent",
  "agentType": "email",
  "timestamp": "2026-07-07T12:01:00.000Z",
  "payload": {
    "event": "email.received",
    "from": "customer@example.com",
    "subject": "Refund request",
    "bodyPreview": "Hi, I need help with my order...",
    "aiDraft": "Dear Customer, Thank you for reaching out...",
    "uid": 4821
  }
}
```

The `event` field inside `payload` is the dot-notation event name. All other fields in `payload` are event-specific data. The bus forwards every `event` message from any non-orchestrator agent directly to `central-orchestrator`.

---

### `instruction`
**Direction:** Orchestrator → Bus → Target Agent  
**When:** The AI decides cross-agent coordination is needed  
**Purpose:** Tells a specific agent to perform an action

```json
{
  "type": "instruction",
  "agentId": "central-orchestrator",
  "agentType": "orchestrator",
  "targetAgentId": "whatsapp-agent",
  "timestamp": "2026-07-07T12:01:05.000Z",
  "payload": {
    "instruction": "Send a WhatsApp message to the last contact acknowledging we received their email",
    "type": "send_followup_message",
    "message": "Hi! We received your email about your refund. Our team is on it and will reply shortly."
  }
}
```

The bus routes this to the WebSocket connection identified by `targetAgentId`. The receiving agent's SDK client calls all registered `onInstruction` handlers with this message.

---

### `registry_updated`
**Direction:** Bus → Orchestrator  
**When:** Any agent sends a `manifest` message, or any agent with a manifest disconnects  
**Purpose:** Keeps the orchestrator's AI prompt up to date without polling

```json
{
  "type": "registry_updated",
  "agentId": "event-bus",
  "agentType": "bus",
  "timestamp": "2026-07-07T12:00:03.000Z",
  "payload": {
    "registry": {
      "email-agent": { ...full manifest... },
      "whatsapp-agent": { ...full manifest... }
    }
  }
}
```

The orchestrator replaces its entire `capabilityRegistry` map with this snapshot and logs the new state. The next analysis call will use the updated registry to build the AI prompt.

---

### `heartbeat`
**Direction:** Agent → Bus (optional, not yet implemented)  
**When:** Periodically while connected  
**Purpose:** Future use — detect stale connections faster than the 30s cleanup interval  
(Currently, stale connections are cleaned up by a `setInterval` on the bus.)

---

## 5. Startup Sequence — Step by Step

This is the exact sequence of messages when all four processes start up.

```
TIME  │  WHO           │  ACTION
──────┼────────────────┼──────────────────────────────────────────────────────
t=0   │  Event Bus     │  Starts WebSocket server on :8765. Waits for connections.
      │                │
t=1   │  Orchestrator  │  Opens WebSocket to bus.
t=2   │  Orchestrator  │  Sends → register { agentId: "central-orchestrator" }
t=3   │  Bus           │  Stores orchestrator in agents map.
      │                │  No manifests yet — no registry_updated sent.
      │                │
t=4   │  Email Agent   │  SDK opens WebSocket to bus.
t=5   │  Email Agent   │  SDK sends → register { agentId: "email-agent" }
t=6   │  Bus           │  Stores email-agent in agents map.
t=7   │  Email Agent   │  SDK sends → manifest { ...email capabilities... }
t=8   │  Bus           │  Stores email manifest.
      │  Bus           │  Sends → registry_updated to orchestrator (1 manifest).
t=9   │  Orchestrator  │  Receives registry_updated. Rebuilds capabilityRegistry.
      │  Orchestrator  │  Logs: "1 agent with manifests: email-agent"
      │                │
t=10  │  WhatsApp Agent│  SDK opens WebSocket to bus.
t=11  │  WhatsApp Agent│  SDK sends → register { agentId: "whatsapp-agent" }
t=12  │  Bus           │  Stores whatsapp-agent in agents map.
t=13  │  WhatsApp Agent│  SDK sends → manifest { ...whatsapp capabilities... }
t=14  │  Bus           │  Stores whatsapp manifest.
      │  Bus           │  Sends → registry_updated to orchestrator (2 manifests).
t=15  │  Orchestrator  │  Receives registry_updated. Rebuilds capabilityRegistry.
      │  Orchestrator  │  Logs: "2 agents with manifests: email-agent, whatsapp-agent"
      │                │
t=30  │  Orchestrator  │  Periodic loop fires for the first time. Calls analyzeEvents().
      │                │  buildSystemPrompt() reads live capabilityRegistry — both agents included.
      │                │  (Event window empty at this point — nothing to analyze.)
```

The order agents start doesn't matter. If the orchestrator starts last, the bus will re-send the full registry snapshot when the orchestrator registers (because `broadcastRegistryUpdate()` is called with a 200ms delay after the orchestrator's `register` is received and manifests exist).

---

## 6. Runtime Flow — Agent to Orchestrator

This is what happens when a new email arrives in Gmail.

```
EMAIL AGENT                    BUS                      ORCHESTRATOR
     │                          │                             │
     │  (IMAP poll fires)        │                             │
     │  fetchNewPrimaryEmails()  │                             │
     │  → email found, UID 4821  │                             │
     │  generateDraftReply()     │                             │
     │  → Gemini returns draft   │                             │
     │                          │                             │
     │──── event ──────────────►│                             │
     │  {                       │                             │
     │    type: "event",        │                             │
     │    agentId: "email-agent"│                             │
     │    payload: {            │                             │
     │      event: "email.recv" │                             │
     │      from: "...",        │                             │
     │      subject: "...",     │                             │
     │      aiDraft: "...",     │                             │
     │      uid: 4821           │                             │
     │    }                     │                             │
     │  }                       │                             │
     │                          │  logEvent() → events.log.jsonl
     │                          │                             │
     │                          │──── forward event ─────────►│
     │                          │  (identical message body)   │
     │                          │                             │
     │                          │              eventWindow.push(msg)
     │                          │              eventWindow has 1 event
     │                          │              triggerReactiveAnalysis()
     │                          │              (2s debounce starts)
     │                          │                             │
     │                          │              [2 seconds pass]
     │                          │                             │
     │                          │              analyzeEvents('reactive')
     │                          │              buildSystemPrompt()
     │                          │              → reads capabilityRegistry
     │                          │              → AI prompt includes both agents
     │                          │              Gemini called with event log
     │                          │              AI returns JSON decision
```

The 2-second debounce is important: if 5 events arrive in rapid succession (e.g. a burst of WhatsApp messages), the debounce resets each time. Gemini is only called once, after the burst settles, and sees all 5 events in the window.

---

## 7. Runtime Flow — Orchestrator to Agent (Instruction)

Continuing from the example above, if the AI decides to send a follow-up WhatsApp message:

```
ORCHESTRATOR                   BUS                    WHATSAPP AGENT
     │                          │                             │
     │  AI returns:             │                             │
     │  {                       │                             │
     │    action: "send_instruct"│                            │
     │    targetAgentId:        │                             │
     │      "whatsapp-agent"    │                             │
     │    structured: {         │                             │
     │      type: "send_        │                             │
     │        followup_message" │                             │
     │      message: "Hi! ..."  │                             │
     │    }                     │                             │
     │  }                       │                             │
     │                          │                             │
     │  validateInstruction()   │                             │
     │  ✓ "whatsapp-agent" has  │                             │
     │    manifest              │                             │
     │  ✓ "send_followup_message"│                            │
     │    is a declared type    │                             │
     │  ✓ "message" param       │                             │
     │    present (required)    │                             │
     │                          │                             │
     │──── instruction ────────►│                             │
     │  {                       │                             │
     │    type: "instruction",  │                             │
     │    targetAgentId:        │                             │
     │      "whatsapp-agent",   │                             │
     │    payload: {            │                             │
     │      instruction: "...", │                             │
     │      type: "send_follow" │                             │
     │      message: "Hi! ..."  │                             │
     │    }                     │                             │
     │  }                       │                             │
     │                          │                             │
     │                          │  agents.get("whatsapp-agent")
     │                          │  → found, WS OPEN           │
     │                          │──── route instruction ─────►│
     │                          │                             │
     │                          │              SDK receives message
     │                          │              msg.type === "instruction"
     │                          │              msg.targetAgentId === "whatsapp-agent"
     │                          │              → calls onInstruction handlers
     │                          │                             │
     │                          │              type === "send_followup_message"
     │                          │              sendWhatsApp(lastContactNumber, message)
     │                          │              → Twilio API called
     │                          │              ✓ Message delivered to customer
     │                          │                             │
     │                          │              orchClient.emit("whatsapp.followup_sent", {...})
     │                          │◄──── event ─────────────────│
     │◄──── forward event ──────│                             │
     │  eventWindow.push()      │                             │
```

---

## 8. The Capability Registry — How Discovery Works

The capability registry is the mechanism that makes the system extensible. Here is the complete lifecycle:

### When an agent connects

```
Agent SDK (connect())
  │
  ├─► sends "register" → Bus stores WS connection
  │
  └─► sends "manifest" → Bus stores capability data
                              │
                              └─► Bus sends "registry_updated" to Orchestrator
                                        │
                                        └─► Orchestrator updates capabilityRegistry Map
                                                  │
                                                  └─► Next analyzeEvents() call uses new registry
```

### What the bus stores per agent

```
agents Map                           manifests Map
────────────────────────────         ─────────────────────────────────────────
"email-agent" → {                    "email-agent" → {
  ws: WebSocket,                       agentId: "email-agent",
  agentId: "email-agent",              agentType: "email",
  agentType: "email",                  version: "1.0.0",
  connectedAt: "2026-07-07T..."        description: "...",
}                                      events: [ { name: "email.received", ... } ],
                                       instructions: [ { name: "log_alert", ... } ]
"whatsapp-agent" → {               }
  ws: WebSocket,
  agentId: "whatsapp-agent",       "whatsapp-agent" → {
  agentType: "whatsapp",             agentId: "whatsapp-agent",
  connectedAt: "2026-07-07T..."      ...
}                                  }
```

The two maps serve different purposes. `agents` is used for message routing (needs the live WebSocket). `manifests` is used for capability discovery (needs the schema data). An agent that connects without sending a manifest has a slot in `agents` but nothing in `manifests`.

### When an agent disconnects

```
WS close event
  │
  ├─► Bus deletes from agents Map (routing no longer works)
  │
  └─► Bus deletes from manifests Map
            │
            └─► Bus sends "registry_updated" to Orchestrator (manifest removed)
                      │
                      └─► Orchestrator removes agent from capabilityRegistry
                                │
                                └─► Next AI prompt will NOT mention this agent
```

The orchestrator's prompt automatically reflects what is currently alive. If the email agent crashes, the next analysis prompt will only describe the WhatsApp agent.

### When the orchestrator restarts

```
Orchestrator WS close → reconnects → sends "register"
  │
  └─► Bus sees "central-orchestrator" registered AND manifests.size > 0
            │
            └─► Bus calls broadcastRegistryUpdate() after 200ms delay
                      │
                      └─► Orchestrator receives full registry snapshot immediately
                                │
                                └─► Capability registry restored — no manual restart needed
```

---

## 9. How the AI Prompt Is Built Dynamically

Every time the orchestrator calls `analyzeEvents()`, it calls `buildSystemPrompt()` which reads `capabilityRegistry` at that moment. Here is what each section of the prompt contains and where it comes from:

```
┌─────────────────────────────────────────────────────────────────┐
│  SYSTEM PROMPT (rebuilt on every analysis call)                 │
├─────────────────────────────────────────────────────────────────┤
│                                                                 │
│  ── CONNECTED AGENTS SECTION ──────────────────────────────     │
│  (Generated from capabilityRegistry at call time)               │
│                                                                 │
│  Agent "email-agent" (type: email, v1.0.0)                      │
│    Monitors Gmail Primary inbox...                              │
│    Events emitted:                                              │
│      • "email.received" — A new email arrived...               │
│        Fields: { from: string, subject: string, ... }          │
│    Instructions accepted:                                       │
│      • "log_alert" — Log a human-review alert...               │
│        Params: { reason (string, required): ... }              │
│                                                                 │
│  Agent "whatsapp-agent" (type: whatsapp, v1.0.0)               │
│    Handles WhatsApp messages via Twilio...                      │
│    Events emitted:                                              │
│      • "whatsapp.received" — A customer sent a message...      │
│      • "whatsapp.replied" — Agent sent a reply...              │
│      • "whatsapp.followup_sent" — Orchestrator follow-up...    │
│      • "whatsapp.alert_logged" — Human-review alert logged...  │
│    Instructions accepted:                                       │
│      • "send_followup_message" — Proactively send a message... │
│        Params: { message (required), to (optional) }           │
│      • "log_alert" — Log an alert...                           │
│        Params: { reason (required) }                           │
│                                                                 │
│  ── SCENARIOS SECTION ──────────────────────────────────────    │
│  (Loaded from rules.yaml — static config, not hardcoded)        │
│                                                                 │
│  Scenario "cross_channel_detected": ...                         │
│  Scenario "urgent_email_detected": ...                          │
│  Scenario "high_volume_alert": ...                              │
│                                                                 │
│  ── VALID INSTRUCTION TYPES SECTION ────────────────────────    │
│  (Generated from manifest.instructions — schema enforcement)    │
│                                                                 │
│  • "email-agent" → "log_alert"                                  │
│  • "whatsapp-agent" → "send_followup_message"                   │
│  • "whatsapp-agent" → "log_alert"                               │
│                                                                 │
│  (AI CANNOT use any combination not in this list)               │
│                                                                 │
└─────────────────────────────────────────────────────────────────┘
```

The user message sent to Gemini contains the event window (last N events with relative timestamps):

```
Current event window (oldest first, with relative timestamps):

[8m ago]  email-agent: {"event":"email.received","from":"customer@...","subject":"Refund","aiDraft":"Dear...","uid":4821}
[3m ago]  whatsapp-agent: {"event":"whatsapp.received","from":"whatsapp:+447...","body":"Hello I need help"}
[3m ago]  whatsapp-agent: {"event":"whatsapp.replied","to":"whatsapp:+447...","reply":"Hi there! How can I..."}

Analyze the full picture and decide if cross-agent coordination is needed.
```

The relative timestamps (`8m ago`, `3m ago`) are computed at call time from `message.timestamp`, so the AI can reason about time gaps between events even on periodic ticks.

---

## 10. Instruction Schema Validation

Before any instruction is sent to an agent, `validateInstruction()` runs three checks. This prevents the AI from hallucinating instruction types or missing required fields.

```
orchestrator sends instruction
         │
         ▼
[Check 1] Does capabilityRegistry have a manifest for targetAgentId?
         │
         ├── NO  → Log error: "Agent X has no manifest. Cannot validate."
         │         Instruction BLOCKED. Nothing sent to bus.
         │
         └── YES ▼
[Check 2] Does the manifest's instructions array contain an entry matching structured.type?
         │
         ├── NO  → Log error: "Unknown instruction Y for agent X. Available: [...]"
         │         Instruction BLOCKED.
         │
         └── YES ▼
[Check 3] Are all parameters marked required: true present in the payload?
         │
         ├── NO  → Log error: "Missing required parameter Z for instruction Y on agent X"
         │         Instruction BLOCKED.
         │
         └── YES ▼
         Instruction DISPATCHED to bus → routed to agent
```

**Example block:** If Gemini hallucinates `"type": "send_email_reply"` for `whatsapp-agent`, validation fails at Check 2 because `send_email_reply` is not in the whatsapp-agent's manifest. The error is logged, nothing is sent, and the whatsapp-agent never receives a confused instruction.

---

## 11. The Orchestrator's Two Analysis Loops

The orchestrator has two independent triggers for calling `analyzeEvents()`:

### Periodic Loop (every 15 seconds)

```
startPeriodicLoop()
  │
  └─► setInterval(15s)
            │
            ├─► [tick 1] analyzeEvents('periodic')
            │            Event window: 0 events → skip
            │
            ├─► [tick 2] analyzeEvents('periodic')
            │            Event window: 3 events
            │            AI: "email came in 8 min ago, no WhatsApp follow-up yet"
            │            → May send instruction
            │
            └─► [tick N] continues forever
```

The periodic loop is the orchestrator's own intelligence. It doesn't need a new event to fire — it detects patterns that emerge over time, like "email arrived 10 minutes ago with no WhatsApp acknowledgement."

### Reactive Loop (2s debounce after new event)

```
New event arrives from bus
  │
  └─► triggerReactiveAnalysis()
            │
            ├─► clearTimeout(existing debounce)
            ├─► setTimeout(2000ms)
            │
            │   [if another event arrives within 2s]
            │   └─► clearTimeout → setTimeout(2000ms) again (burst handled)
            │
            └─► [after 2s of silence]
                    analyzeEvents('reactive')
                    Event window now includes all burst events
                    AI sees the complete picture
```

The debounce prevents Gemini from being called 10 times when 10 WhatsApp messages arrive at once. It waits for the burst to finish, then analyzes once.

### Cooldown Gate (30 seconds)

Analysis always runs. The cooldown only blocks **sending** instructions:

```
analyzeEvents() runs
  │
  ├─► AI returns action: "none" → nothing to send (cooldown irrelevant)
  │
  └─► AI returns action: "send_instruction"
            │
            ├─► now - lastInstructionTime < 30s
            │         → Log: "Instruction deferred — cooldown active (Xs left)"
            │           Nothing sent. Analysis result still logged.
            │
            └─► now - lastInstructionTime >= 30s
                      → validateInstruction()
                      → sendInstruction()
                      → lastInstructionTime = now
```

This separation means the AI always sees the full current picture, even during cooldown. It just can't act during cooldown.

---

## 12. Adding a New Agent — Zero Orchestrator Changes

This is the core design goal. Here is exactly what you need to do to add, for example, a Telegram agent:

### Step 1: Create the agent file

```typescript
// agents/telegram-agent/src/index.ts
import { OrchestrationClient } from '@orchestration/sdk-client';

const orchClient = new OrchestrationClient({
  agentId: 'telegram-agent',
  agentType: 'telegram',
  manifest: {
    version: '1.0.0',
    description: 'Handles Telegram messages via the Telegram Bot API.',
    events: [
      {
        name: 'telegram.received',
        description: 'A user sent a Telegram message to the bot.',
        schema: {
          chatId: 'number — Telegram chat ID',
          from:   'string — sender username',
          text:   'string — message text',
        },
      },
    ],
    instructions: [
      {
        name: 'send_telegram_message',
        description: 'Send a proactive Telegram message to a specific chat.',
        parameters: {
          chatId:  { type: 'number', description: 'Telegram chat ID', required: true },
          message: { type: 'string', description: 'Message text to send', required: true },
        },
      },
    ],
  },
});

// ... rest of agent implementation
```

### Step 2: Add a package.json and connect the agent

```json
{
  "name": "@orchestration/telegram-agent",
  "dependencies": {
    "@orchestration/sdk-client": "*",
    "node-telegram-bot-api": "^0.64.0",
    "dotenv": "^16.4.0"
  }
}
```

### Step 3: Run it

```bash
npx tsx agents/telegram-agent/src/index.ts
```

### What happens automatically

```
Telegram agent starts
  │
  SDK connects to bus
  SDK sends register
  SDK sends manifest { "telegram.received", "send_telegram_message" }
  │
  Bus stores manifest
  Bus sends registry_updated to orchestrator (now 3 agents)
  │
  Orchestrator rebuilds capabilityRegistry (email + whatsapp + telegram)
  │
  Next analyzeEvents() call:
    buildSystemPrompt() now includes:
    ──────────────────────────────────
    Agent "telegram-agent" (type: telegram, v1.0.0)
      Handles Telegram messages via the Telegram Bot API.
      Events emitted:
        • "telegram.received" — A user sent a Telegram message
      Instructions accepted:
        • "send_telegram_message" — Send a proactive Telegram message
    ──────────────────────────────────

    Valid instruction types now include:
      • "telegram-agent" → "send_telegram_message"
    ──────────────────────────────────

  AI can now coordinate across email + whatsapp + telegram
  without any changes to the orchestrator, bus, or other agents.
```

Zero changes to: `packages/event-bus/`, `packages/central-orchestrator/`, `agents/email-agent/`, `agents/whatsapp-agent/`.

---

## 13. Full Message Reference

### Messages sent by agents (via SDK)

| Message | Sender | Receiver | Triggered by |
|---|---|---|---|
| `register` | Any agent | Bus | SDK `connect()` — WS open event |
| `manifest` | Any agent with manifest declared | Bus | SDK `connect()` — immediately after register |
| `event` | Any agent | Bus → Orchestrator | `orchClient.emit(eventType, data)` |

### Messages sent by the orchestrator

| Message | Sender | Receiver | Triggered by |
|---|---|---|---|
| `register` | Orchestrator | Bus | WS open event |
| `instruction` | Orchestrator | Bus → Target Agent | AI decision + validation pass + cooldown clear |

### Messages sent by the bus

| Message | Sender | Receiver | Triggered by |
|---|---|---|---|
| `registry_updated` | Bus | Orchestrator | New manifest received, or agent with manifest disconnects |
| Forwarded `event` | Bus (forwards unchanged) | Orchestrator | Any `event` from a non-orchestrator agent |
| Forwarded `instruction` | Bus (forwards unchanged) | Target agent | Any `instruction` from orchestrator |

---

## 14. Data Flow Diagram

```
                    ┌──────────────────────────────────────────────────────────┐
                    │                   EVENT BUS :8765                        │
                    │                                                          │
                    │  ┌──────────────┐          ┌──────────────────────────┐ │
                    │  │ agents Map   │          │ manifests Map            │ │
                    │  │              │          │                          │ │
                    │  │ email-agent  │          │ email-agent → {          │ │
                    │  │   → WS conn  │          │   events: [...]          │ │
                    │  │              │          │   instructions: [...]    │ │
                    │  │ whatsapp-    │          │ }                        │ │
                    │  │  agent       │          │                          │ │
                    │  │   → WS conn  │          │ whatsapp-agent → {       │ │
                    │  │              │          │   events: [...]          │ │
                    │  │ central-     │          │   instructions: [...]    │ │
                    │  │  orchestrator│          │ }                        │ │
                    │  │   → WS conn  │          └──────────────────────────┘ │
                    │  └──────────────┘                                       │
                    │  events.log.jsonl ← all events appended here            │
                    └──────────────────────────────────────────────────────────┘
                              ▲  ▲  ▲  │  │  │
                              │  │  │  │  │  │
         ┌────────────────────┘  │  └──┼──┘  └──────────────────────────┐
         │                       │     │                                 │
         │ register              │     │ registry_updated                │ instruction
         │ manifest              │     │ (to orchestrator)               │ (to whatsapp-agent)
         │ events                │     │                                 │
         │                       │     │                                 ▼
  ┌──────┴──────────┐     ┌──────┴──┐  │             ┌──────────────────────────────────────┐
  │  email-agent    │     │whatsapp │  │             │   central-orchestrator               │
  │                 │     │-agent   │  │             │                                      │
  │ IMAP poller     │     │         │  │             │  capabilityRegistry Map              │
  │ Gmail Primary   │     │ Express │  │             │    email-agent → manifest            │
  │ UID watermark   │     │ :3000   │  └────────────►│    whatsapp-agent → manifest         │
  │                 │     │         │                │                                      │
  │ Gemini draft    │     │ Twilio  │                │  eventWindow[] (last 20 events)      │
  │ generation      │     │ webhook │                │                                      │
  │                 │     │         │                │  ┌──────────────────────────────┐   │
  │ orchClient      │     │ Gemini  │                │  │  buildSystemPrompt()         │   │
  │  .emit()        │     │ replies │                │  │  → reads capabilityRegistry  │   │
  │                 │     │         │                │  │  → dynamic agent section     │   │
  └─────────────────┘     │ orchCl  │                │  │  → rules.yaml scenarios      │   │
                          │  .emit()│                │  │  → valid instruction types   │   │
                          │  .onInst│                │  └──────────────────────────────┘   │
                          └─────────┘                │                                      │
                               ▲                     │  Gemini 2.5 Flash                    │
                               │                     │    ↑ prompt  ↓ JSON decision         │
                               │                     │                                      │
                               └─────────────────────│  validateInstruction()               │
                                   instruction        │  sendInstruction()                   │
                                   (if AI decides     │                                      │
                                    to coordinate)    │  ⏱ setInterval(15s) periodic loop   │
                                                      │  ⚡ debounced reactive trigger (2s)  │
                                                      └──────────────────────────────────────┘
```

---

*Document generated from the codebase at `D:\ForceEquals\Orchastration_Solution`*  
*Last updated: 2026-07-07*
