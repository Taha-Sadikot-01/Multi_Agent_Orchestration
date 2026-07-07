import { GoogleGenerativeAI } from '@google/generative-ai';
import WebSocket from 'ws';
import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import * as dotenv from 'dotenv';

dotenv.config({ path: path.join(process.cwd(), '.env') });

// ─── Config ───────────────────────────────────────────────────────────────────

const BUS_URL       = process.env['BUS_URL'] ?? 'ws://localhost:8765';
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
const rules     = yaml.load(fs.readFileSync(rulesPath, 'utf8')) as Rules;

const ANALYSIS_WINDOW      = rules.orchestrator?.analysis_window ?? 20;
const ANALYSIS_INTERVAL_MS = (rules.orchestrator?.analysis_interval_seconds ?? 15) * 1_000;
const COOLDOWN_MS          = (rules.orchestrator?.cooldown_seconds ?? 30) * 1_000;

// ─── Types ────────────────────────────────────────────────────────────────────

interface AgentMessage {
  type: 'register' | 'event' | 'instruction' | 'heartbeat' | 'manifest' | 'registry_updated';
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

// Mirrors AgentManifest from the SDK
interface AgentManifest {
  agentId: string;
  agentType: string;
  version: string;
  description: string;
  events: Array<{ name: string; description: string; schema: Record<string, string> }>;
  instructions: Array<{
    name: string;
    description: string;
    parameters: Record<string, { type: string; description: string; required?: boolean }>;
  }>;
}

// ─── State ────────────────────────────────────────────────────────────────────

const eventWindow: AgentMessage[]     = [];
/** Live capability registry — rebuilt whenever any agent connects/disconnects */
const capabilityRegistry              = new Map<string, AgentManifest>();
let lastInstructionTime               = 0;
let reactiveDebounce: ReturnType<typeof setTimeout> | null = null;
let ws: WebSocket | null              = null;

// ─── Dynamic Prompt Builder ───────────────────────────────────────────────────
// This replaces the previously hardcoded agent list.
// When a new agent connects with a manifest, the registry updates automatically
// and the next analysis call picks up the new agent — zero code changes needed.

function buildSystemPrompt(trigger: string, canAct: boolean, cooldownRemaining: number, eventCount: number): string {
  // ── Agent capability section ──────────────────────────────────────────────
  let agentSection: string;

  if (capabilityRegistry.size === 0) {
    agentSection = '(No agents have registered capability manifests yet. Wait for agents to connect.)';
  } else {
    agentSection = [...capabilityRegistry.values()].map((m) => {
      const eventsBlock = m.events.length === 0
        ? '    (none declared)'
        : m.events.map((e) => {
            const fields = Object.entries(e.schema)
              .map(([k, v]) => `${k}: ${v}`)
              .join(', ');
            return `    • "${e.name}" — ${e.description}\n      Fields: { ${fields} }`;
          }).join('\n');

      const instructionsBlock = m.instructions.length === 0
        ? '    (none declared — cannot receive orchestrator instructions)'
        : m.instructions.map((i) => {
            const params = Object.entries(i.parameters)
              .map(([k, p]) => `${k} (${p.type}${p.required ? ', required' : ', optional'}): ${p.description}`)
              .join('; ');
            return `    • "${i.name}" — ${i.description}\n      Params: { ${params} }`;
          }).join('\n');

      return [
        `Agent "${m.agentId}" (type: ${m.agentType}, v${m.version})`,
        `  ${m.description}`,
        `  Events emitted:`,
        eventsBlock,
        `  Instructions accepted:`,
        instructionsBlock,
      ].join('\n');
    }).join('\n\n');
  }

  // ── Scenario section (from rules.yaml — static config, not hardcoded) ────
  const scenariosText = (rules.orchestrator?.scenarios ?? [])
    .map((s) => `Scenario "${s.name}":\n${s.description.trim()}`)
    .join('\n\n');

  // ── Instruction schema reminder ───────────────────────────────────────────
  // Build the concrete list of valid (agentId, instructionType) pairs so the
  // AI cannot hallucinate an instruction that doesn't exist.
  const validInstructions = [...capabilityRegistry.values()]
    .flatMap((m) => m.instructions.map((i) => `  • "${m.agentId}" → "${i.name}"`))
    .join('\n') || '  (none available yet)';

  return `You are the Central Orchestrator AI for a multi-agent customer support system.
You run on a periodic analysis loop and also react to new events.
Your role is to monitor all agent activity, detect cross-agent patterns, and coordinate agents.

━━━ CONNECTED AGENTS (auto-discovered from live capability registry) ━━━

${agentSection}

━━━ SCENARIOS TO WATCH FOR (from rules.yaml) ━━━

${scenariosText}

━━━ CONTEXT ━━━

- Analysis trigger: ${trigger} (${trigger === 'periodic' ? 'scheduled periodic check' : 'triggered by new incoming event'})
- Can send instructions right now: ${canAct ? 'YES' : `NO — cooldown active, ${cooldownRemaining}s remaining`}
- Event window: ${eventCount} event(s)

━━━ VALID INSTRUCTION TYPES (schema-enforced) ━━━

You may ONLY use these (agentId → instructionType) combinations:
${validInstructions}

The "type" in your structured response MUST exactly match one of the instruction names above.
The parameters you include MUST match that instruction's declared parameter schema.

━━━ RESPONSE FORMAT ━━━

Respond with ONLY valid JSON, no markdown, no extra text.

If action is needed AND you can act now:
{
  "action": "send_instruction",
  "targetAgentId": "<one of the agentIds above>",
  "instruction": "Plain-English description of what the agent should do",
  "structured": {
    "type": "<exact instruction name from the agent's declared instructions>",
    "<param>": "<value matching the instruction parameter schema>"
  },
  "reason": "What you observed in the events that led to this decision"
}

If no action is needed, or cooldown is active:
{
  "action": "none",
  "reason": "Brief explanation of what you observed and why no action is taken right now"
}

Rules:
- Only send instructions when there is a clear cross-agent coordination need.
- "reason" must always explain what you observed, even when action is "none".
- Messages sent to users must be friendly, professional, and under 160 characters.
- Never send the same instruction twice for the same situation.`;
}

// ─── Instruction Schema Validator ─────────────────────────────────────────────
// Validates the AI's chosen instruction against the agent's declared schema
// before sending, preventing malformed instructions from reaching agents.

interface ValidationResult {
  valid: boolean;
  error?: string;
}

function validateInstruction(
  targetAgentId: string,
  instructionType: string,
  params: Record<string, unknown>,
): ValidationResult {
  const manifest = capabilityRegistry.get(targetAgentId);
  if (!manifest) {
    return {
      valid: false,
      error: `Agent "${targetAgentId}" has no registered manifest. Cannot validate instruction.`,
    };
  }

  const schema = manifest.instructions.find((i) => i.name === instructionType);
  if (!schema) {
    const available = manifest.instructions.map((i) => i.name).join(', ') || '(none)';
    return {
      valid: false,
      error: `Unknown instruction "${instructionType}" for "${targetAgentId}". Available: [${available}]`,
    };
  }

  // Check required parameters
  for (const [paramName, paramDef] of Object.entries(schema.parameters)) {
    if (paramDef.required && !(paramName in params)) {
      return {
        valid: false,
        error: `Missing required parameter "${paramName}" for instruction "${instructionType}" on "${targetAgentId}"`,
      };
    }
  }

  return { valid: true };
}

// ─── Instruction Sender ───────────────────────────────────────────────────────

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

// ─── AI Analysis ──────────────────────────────────────────────────────────────
// Called both periodically (own timer) and reactively (after new events).
// Analysis always runs; only SENDING is gated by the cooldown.

async function analyzeEvents(trigger: 'periodic' | 'reactive'): Promise<void> {
  const relevant = eventWindow.filter(
    (e) => e.payload['event'] !== 'agent.connected',
  );

  if (relevant.length === 0) {
    if (trigger === 'periodic') {
      console.log('[Orchestrator] ⏱ Periodic tick — event window is empty, nothing to analyze.');
    }
    return;
  }

  const now              = Date.now();
  const canAct           = now - lastInstructionTime >= COOLDOWN_MS;
  const cooldownRemaining = canAct
    ? 0
    : Math.ceil((COOLDOWN_MS - (now - lastInstructionTime)) / 1_000);

  // Build event log with relative timestamps so the AI can reason about time gaps
  const eventLog = relevant.map((e) => {
    const ageMs  = now - new Date(e.timestamp).getTime();
    const ageSec = Math.round(ageMs / 1_000);
    const ageStr = ageSec < 60
      ? `${ageSec}s ago`
      : `${Math.round(ageSec / 60)}m ago`;
    return `[${ageStr}] ${e.agentId}: ${JSON.stringify(e.payload)}`;
  }).join('\n');

  const triggerIcon = trigger === 'periodic' ? '⏱' : '⚡';
  const registryNote = capabilityRegistry.size > 0
    ? `[${[...capabilityRegistry.keys()].join(', ')}]`
    : '(empty)';

  console.log(`\n[Orchestrator] ${triggerIcon} Analysis (${trigger}) — ${relevant.length} event(s) in window`);
  console.log(`[Orchestrator]   Registry: ${registryNote}`);
  console.log(`[Orchestrator]   Can act : ${canAct ? 'YES' : `NO (cooldown: ${cooldownRemaining}s left)`}`);

  const systemPrompt  = buildSystemPrompt(trigger, canAct, cooldownRemaining, relevant.length);
  const userMessage   = `Current event window (oldest first, with relative timestamps):\n\n${eventLog}\n\nAnalyze the full picture and decide if cross-agent coordination is needed.`;

  try {
    const model = genAI.getGenerativeModel({
      model: 'gemini-2.5-flash',
      systemInstruction: systemPrompt,
      generationConfig: {
        responseMimeType: 'application/json',  // forces pure JSON — no markdown wrapping
      },
    });

    const result = await model.generateContent(userMessage);
    const raw    = result.response.text().trim();

    // Parse decision
    let decision: OrchestratorDecision;
    try {
      decision = JSON.parse(raw) as OrchestratorDecision;
    } catch {
      const jsonMatch = raw.match(/\{[\s\S]*\}/);
      if (!jsonMatch) {
        console.error('[Orchestrator] ✗ Could not parse AI response as JSON');
        console.error(`[Orchestrator]   Raw: ${raw}`);
        return;
      }
      decision = JSON.parse(jsonMatch[0]) as OrchestratorDecision;
    }

    console.log(`[Orchestrator]   AI decision: "${decision.action}"`);
    if (decision.reason) {
      console.log(`[Orchestrator]   Reasoning  : ${decision.reason}`);
    }

    if (decision.action === 'send_instruction' && decision.targetAgentId) {
      if (!canAct) {
        console.log(`[Orchestrator]   Instruction deferred — cooldown active (${cooldownRemaining}s left)`);
      } else {
        // ── Schema validation before dispatch ─────────────────────────────────
        const structuredPayload = decision.structured ?? {};
        const instructionType   = (structuredPayload['type'] as string) ?? '';

        const validation = validateInstruction(decision.targetAgentId, instructionType, structuredPayload);
        if (!validation.valid) {
          console.error(`[Orchestrator] ✗ Instruction blocked — schema validation failed:`);
          console.error(`[Orchestrator]   ${validation.error}`);
          console.error(`[Orchestrator]   AI proposed: ${JSON.stringify(decision.structured)}`);
        } else {
          lastInstructionTime = now;
          sendInstruction(decision.targetAgentId, {
            instruction: decision.instruction ?? '',
            ...structuredPayload,
          });
        }
      }
    }

  } catch (err) {
    const e = err as Error;
    console.error(`[Orchestrator] ✗ Gemini call failed: ${e.message}`);
    console.error(e.stack);
  }

  console.log('[Orchestrator] ────────────────────────────────────────────────\n');
}

// ─── Reactive Trigger (debounced) ─────────────────────────────────────────────
// Waits 2s for any burst of events to settle before analyzing.

function triggerReactiveAnalysis(): void {
  if (reactiveDebounce) clearTimeout(reactiveDebounce);
  reactiveDebounce = setTimeout(() => {
    analyzeEvents('reactive').catch((e) =>
      console.error('[Orchestrator] Reactive analysis error:', e),
    );
  }, 2_000);
}

// ─── Periodic Analysis Loop ───────────────────────────────────────────────────
// The orchestrator's own intelligence — thinks on its own schedule, not just
// when agents poke it. Enables time-gap reasoning like "no follow-up in 5 min."

function startPeriodicLoop(): void {
  console.log(`[Orchestrator] ⏱ Periodic loop started (every ${ANALYSIS_INTERVAL_MS / 1_000}s)`);
  setInterval(() => {
    analyzeEvents('periodic').catch((e) =>
      console.error('[Orchestrator] Periodic analysis error:', e),
    );
  }, ANALYSIS_INTERVAL_MS);
}

// ─── Bus Connection ───────────────────────────────────────────────────────────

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
    // Note: the bus will re-send the full capability registry automatically
    // after the orchestrator registers, so no manual request is needed.
  });

  ws.on('message', (raw: Buffer) => {
    let msg: AgentMessage;
    try {
      msg = JSON.parse(raw.toString()) as AgentMessage;
    } catch {
      return;
    }

    // ── Capability Registry Update ────────────────────────────────────────────
    // The bus pushes this whenever any agent's manifest changes.
    // This is what makes the system fully dynamic — zero orchestrator code
    // changes needed when adding a new agent type.
    if (msg.type === 'registry_updated') {
      const registry = msg.payload['registry'] as Record<string, AgentManifest> | undefined;
      if (!registry) return;

      capabilityRegistry.clear();
      for (const [id, manifest] of Object.entries(registry)) {
        capabilityRegistry.set(id, manifest);
      }

      console.log(`\n[Orchestrator] 📋 Capability registry updated — ${capabilityRegistry.size} agent(s) with manifests:`);
      for (const [id, m] of capabilityRegistry) {
        const eventNames       = m.events.map((e) => e.name).join(', ') || '(none)';
        const instructionNames = m.instructions.map((i) => i.name).join(', ') || '(none)';
        console.log(`  • ${id} v${m.version}`);
        console.log(`    Events     : ${eventNames}`);
        console.log(`    Instructions: ${instructionNames}`);
      }
      console.log('');
      return;
    }

    // ── Incoming Events ───────────────────────────────────────────────────────
    if (msg.type !== 'event') return;

    const eventName = (msg.payload['event'] as string) ?? 'unknown';
    console.log(`[Orchestrator] ← Event from "${msg.agentId}": ${eventName}`);

    // Sliding window
    eventWindow.push(msg);
    if (eventWindow.length > ANALYSIS_WINDOW) eventWindow.shift();

    // Trigger reactive analysis (debounced)
    if (eventName !== 'agent.connected') {
      triggerReactiveAnalysis();
    }
  });

  ws.on('close', () => {
    console.log('[Orchestrator] Disconnected from bus. Reconnecting in 5s...');
    setTimeout(connect, 5_000);
  });

  ws.on('error', (err: Error) => {
    console.error('[Orchestrator] WS error:', err.message);
  });
}

// ─── Boot ─────────────────────────────────────────────────────────────────────

console.log('');
console.log('╔══════════════════════════════════════════════════════╗');
console.log('║        Central Orchestrator AI                        ║');
console.log(`║  Analysis every : ${String(ANALYSIS_INTERVAL_MS / 1_000).padEnd(4)}s (periodic loop)         ║`);
console.log(`║  Instruction gap: ${String(COOLDOWN_MS / 1_000).padEnd(4)}s min between actions    ║`);
console.log(`║  Event window   : last ${String(ANALYSIS_WINDOW).padEnd(3)} events                  ║`);
console.log('║  Discovery mode : dynamic (Capability Manifest)       ║');
console.log('╚══════════════════════════════════════════════════════╝');
console.log('');
console.log('[Orchestrator] Scenarios loaded from rules.yaml:');
(rules.orchestrator?.scenarios ?? []).forEach((s) =>
  console.log(`  • ${s.name}`),
);
console.log('');
console.log('[Orchestrator] Waiting for agents to register manifests...');
console.log('[Orchestrator] (Prompt is built dynamically — no hardcoded agent list)');
console.log('');

connect();
startPeriodicLoop();
