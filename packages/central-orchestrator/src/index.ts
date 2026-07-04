import { GoogleGenerativeAI } from '@google/generative-ai';
import WebSocket from 'ws';
import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import * as dotenv from 'dotenv';

dotenv.config({ path: path.join(process.cwd(), '.env') });

// ─── Config ──────────────────────────────────────────────────────────────────

const BUS_URL = process.env['BUS_URL'] ?? 'ws://localhost:8765';
const GOOGLE_API_KEY = process.env['GOOGLE_API_KEY'] ?? '';

if (!GOOGLE_API_KEY) {
  console.error('[Orchestrator] ✗ GOOGLE_API_KEY not set in .env');
  process.exit(1);
}

const genAI = new GoogleGenerativeAI(GOOGLE_API_KEY);

// ─── Load Rules ───────────────────────────────────────────────────────────────

interface Scenario {
  name: string;
  description: string;
}

interface Rules {
  orchestrator: {
    analysis_window: number;
    analysis_interval_seconds: number;
    cooldown_seconds: number;
    scenarios: Scenario[];
  };
}

const rulesPath = path.join(process.cwd(), 'rules.yaml');
const rules = yaml.load(fs.readFileSync(rulesPath, 'utf8')) as Rules;

const ANALYSIS_WINDOW      = rules.orchestrator?.analysis_window ?? 20;
const ANALYSIS_INTERVAL_MS = (rules.orchestrator?.analysis_interval_seconds ?? 15) * 1_000;
const COOLDOWN_MS          = (rules.orchestrator?.cooldown_seconds ?? 30) * 1_000;

// ─── Types ───────────────────────────────────────────────────────────────────

interface AgentMessage {
  type: string;
  agentId: string;
  agentType: string;
  targetAgentId?: string;
  timestamp: string;
  payload: Record<string, unknown>;
}

interface OrchestratorDecision {
  action: 'send_instruction' | 'none';
  targetAgentId?: string;
  instruction?: string;
  structured?: Record<string, unknown>;
  reason?: string;
}

// ─── State ───────────────────────────────────────────────────────────────────

const eventWindow: AgentMessage[]   = [];
let lastInstructionTime             = 0;  // when we last sent an instruction
let reactiveDebounce: ReturnType<typeof setTimeout> | null = null;
let ws: WebSocket | null            = null;

// ─── Instruction Sender ──────────────────────────────────────────────────────

function sendInstruction(targetAgentId: string, payload: Record<string, unknown>): void {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    console.error('[Orchestrator] Cannot send instruction — not connected to bus');
    return;
  }
  const msg: AgentMessage = {
    type: 'instruction',
    agentId: 'central-orchestrator',
    agentType: 'orchestrator',
    targetAgentId,
    timestamp: new Date().toISOString(),
    payload,
  };
  ws.send(JSON.stringify(msg));
  console.log(`[Orchestrator] ✓ Instruction dispatched → "${targetAgentId}"`);
  console.log(`[Orchestrator]   ${JSON.stringify(payload, null, 2)}`);
}

// ─── AI Analysis ─────────────────────────────────────────────────────────────
// Called both periodically (own timer) and reactively (after new events).
// The cooldown only gates SENDING instructions — analysis always runs so the
// AI stays aware of the full picture even when it cannot act yet.

async function analyzeEvents(trigger: 'periodic' | 'reactive'): Promise<void> {
  const relevant = eventWindow.filter(
    (e) => e.payload['event'] !== 'agent.connected'
  );

  if (relevant.length === 0) {
    if (trigger === 'periodic') {
      console.log('[Orchestrator] ⏱ Periodic tick — event window is empty, nothing to analyze.');
    }
    return;
  }

  const now = Date.now();
  const canAct = now - lastInstructionTime >= COOLDOWN_MS;
  const cooldownRemaining = canAct
    ? 0
    : Math.ceil((COOLDOWN_MS - (now - lastInstructionTime)) / 1_000);

  // Build scenario descriptions from rules.yaml
  const scenariosText = (rules.orchestrator?.scenarios ?? [])
    .map((s) => `Scenario "${s.name}":\n${s.description.trim()}`)
    .join('\n\n');

  // Build event log with relative timestamps so AI can reason about time gaps
  const eventLog = relevant.map((e) => {
    const ageMs  = now - new Date(e.timestamp).getTime();
    const ageSec = Math.round(ageMs / 1_000);
    const ageStr = ageSec < 60
      ? `${ageSec}s ago`
      : `${Math.round(ageSec / 60)}m ago`;
    return `[${ageStr}] ${e.agentId}: ${JSON.stringify(e.payload)}`;
  }).join('\n');

  const systemPrompt = `You are the Central Orchestrator AI for a multi-agent customer support system.
You run on a periodic analysis loop and also react to new events.
Your role is to monitor all agent activity, detect cross-agent patterns, and coordinate agents.

Connected agents:
- "email-agent": Monitors Gmail Primary inbox. Generates AI draft replies (shown in console, not sent). Emits "email.received" events.
- "whatsapp-agent": Handles WhatsApp via Twilio sandbox. Sends AI replies automatically. Emits "whatsapp.received" and "whatsapp.replied" events.

Scenarios to watch for:
${scenariosText}

Context:
- Analysis trigger: ${trigger} (${trigger === 'periodic' ? 'scheduled periodic check' : 'triggered by new incoming event'})
- Can send instructions right now: ${canAct ? 'YES' : `NO — cooldown active, ${cooldownRemaining}s remaining`}
- Event window size: ${relevant.length} events

RESPONSE FORMAT — respond with ONLY valid JSON, no extra text:

If action is needed AND you can act:
{
  "action": "send_instruction",
  "targetAgentId": "whatsapp-agent",
  "instruction": "Plain-English description of what the agent should do",
  "structured": {
    "type": "send_followup_message",
    "message": "Exact message text to send to the WhatsApp user"
  }
}

If no action is needed, or cooldown is active:
{
  "action": "none",
  "reason": "Brief explanation of your analysis and why no action is taken right now"
}

Rules:
- Only send instructions when there is a clear cross-agent coordination need.
- The "reason" field should always explain what you observed in the events, even if action is "none".
- Messages must be friendly, professional, and under 160 characters.
- Never send the same instruction twice for the same situation.`;

  const userMessage = `Current event window (most recent first, with relative timestamps):\n\n${eventLog}\n\nAnalyze the full picture and decide if cross-agent coordination is needed.`;

  const triggerIcon = trigger === 'periodic' ? '⏱' : '⚡';
  console.log(`\n[Orchestrator] ${triggerIcon} Analysis (${trigger}) — ${relevant.length} events in window`);
  console.log(`[Orchestrator]   Can send instructions: ${canAct ? 'YES' : `NO (cooldown: ${cooldownRemaining}s left)`}`);

  try {
    const model = genAI.getGenerativeModel({
      model: 'gemini-2.5-flash',
      systemInstruction: systemPrompt,
      generationConfig: {
        responseMimeType: 'application/json',  // forces pure JSON — no markdown wrapping
      },
    });

    const result = await model.generateContent(userMessage);
    const raw = result.response.text().trim();

    // Parse decision
    let decision: OrchestratorDecision;
    try {
      decision = JSON.parse(raw) as OrchestratorDecision;
    } catch {
      const jsonMatch = raw.match(/\{[\s\S]*\}/);
      if (!jsonMatch) {
        console.error('[Orchestrator] ✗ Could not parse AI response as JSON');
        console.error(`[Orchestrator]   Raw response: ${raw}`);
        return;
      }
      decision = JSON.parse(jsonMatch[0]) as OrchestratorDecision;
    }

    console.log(`[Orchestrator]   AI decision: "${decision.action}"`);
    if (decision.reason) {
      console.log(`[Orchestrator]   Reasoning  : ${decision.reason}`);
    }

    if (decision.action === 'send_instruction' && decision.targetAgentId && canAct) {
      lastInstructionTime = now;
      sendInstruction(decision.targetAgentId, {
        instruction: decision.instruction ?? '',
        ...decision.structured,
      });
    } else if (decision.action === 'send_instruction' && !canAct) {
      console.log(`[Orchestrator]   Instruction deferred — cooldown active (${cooldownRemaining}s left)`);
    }

  } catch (err) {
    const e = err as Error;
    console.error(`[Orchestrator] ✗ Gemini call failed: ${e.message}`);
    console.error(e.stack);
  }

  console.log('[Orchestrator] ────────────────────────────────────────────────\n');
}

// ─── Reactive Trigger (debounced) ────────────────────────────────────────────
// When a new event arrives, we wait 2s for any burst to settle, then analyze.
// This prevents calling Gemini 10 times when 10 events arrive at once.

function triggerReactiveAnalysis(): void {
  if (reactiveDebounce) clearTimeout(reactiveDebounce);
  reactiveDebounce = setTimeout(() => {
    analyzeEvents('reactive').catch((e) =>
      console.error('[Orchestrator] Reactive analysis error:', e)
    );
  }, 2_000);
}

// ─── Periodic Analysis Loop ───────────────────────────────────────────────────
// This is the "own intelligence" the orchestrator has — it thinks on its own
// schedule, not just when agents poke it. Useful for detecting time-based
// patterns like "email came in 5 minutes ago, no WhatsApp follow-up yet."

function startPeriodicLoop(): void {
  console.log(`[Orchestrator] ⏱ Periodic analysis loop started (every ${ANALYSIS_INTERVAL_MS / 1_000}s)`);
  setInterval(() => {
    analyzeEvents('periodic').catch((e) =>
      console.error('[Orchestrator] Periodic analysis error:', e)
    );
  }, ANALYSIS_INTERVAL_MS);
}

// ─── Bus Connection ──────────────────────────────────────────────────────────

function connect(): void {
  console.log(`[Orchestrator] Connecting to bus at ${BUS_URL}...`);
  ws = new WebSocket(BUS_URL);

  ws.on('open', () => {
    console.log('[Orchestrator] ✓ Connected to bus');
    ws!.send(JSON.stringify({
      type: 'register',
      agentId: 'central-orchestrator',
      agentType: 'orchestrator',
      timestamp: new Date().toISOString(),
      payload: {},
    }));
  });

  ws.on('message', (raw: Buffer) => {
    let msg: AgentMessage;
    try {
      msg = JSON.parse(raw.toString()) as AgentMessage;
    } catch {
      return;
    }

    if (msg.type !== 'event') return;

    const eventName = (msg.payload['event'] as string) ?? 'unknown';
    console.log(`[Orchestrator] ← New event from "${msg.agentId}": ${eventName}`);

    // Add to sliding window
    eventWindow.push(msg);
    if (eventWindow.length > ANALYSIS_WINDOW) eventWindow.shift();

    // Debounced reactive analysis — fires 2s after the last event in a burst
    if (eventName !== 'agent.connected') {
      triggerReactiveAnalysis();
    }
  });

  ws.on('close', () => {
    console.log('[Orchestrator] Disconnected. Reconnecting in 5s...');
    setTimeout(connect, 5_000);
  });

  ws.on('error', (err: Error) => {
    console.error('[Orchestrator] WS error:', err.message);
  });
}

// ─── Boot ─────────────────────────────────────────────────────────────────────

console.log('');
console.log('╔══════════════════════════════════════════════╗');
console.log('║        Central Orchestrator AI               ║');
console.log(`║  Analysis every : ${ANALYSIS_INTERVAL_MS / 1_000}s (periodic loop)        ║`);
console.log(`║  Instruction gap: ${COOLDOWN_MS / 1_000}s min between actions  ║`);
console.log(`║  Event window   : last ${ANALYSIS_WINDOW} events               ║`);
console.log('╚══════════════════════════════════════════════╝');
console.log('');
console.log('[Orchestrator] Active scenarios from rules.yaml:');
(rules.orchestrator?.scenarios ?? []).forEach((s) =>
  console.log(`  • ${s.name}`)
);
console.log('');

connect();
startPeriodicLoop();
