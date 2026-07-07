import { WebSocketServer, WebSocket } from 'ws';
import * as fs from 'fs';
import * as path from 'path';
import * as dotenv from 'dotenv';

dotenv.config({ path: path.join(process.cwd(), '.env') });

// ─── Config ──────────────────────────────────────────────────────────────────

const PORT     = parseInt(process.env['BUS_PORT'] ?? '8765', 10);
const LOG_FILE = path.join(process.cwd(), 'events.log.jsonl');

// ─── Types ───────────────────────────────────────────────────────────────────

interface AgentMessage {
  type: 'register' | 'event' | 'instruction' | 'heartbeat' | 'manifest' | 'registry_updated';
  agentId: string;
  agentType: string;
  targetAgentId?: string;
  timestamp: string;
  payload: Record<string, unknown>;
}

interface ConnectedAgent {
  ws: WebSocket;
  agentId: string;
  agentType: string;
  connectedAt: string;
}

// Mirrors AgentManifest from the SDK (no import needed — bus is standalone)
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

// ─── Registries ──────────────────────────────────────────────────────────────
// agents   — live WebSocket connections, keyed by agentId
// manifests — capability declarations, keyed by agentId (persists only while connected)

const agents    = new Map<string, ConnectedAgent>();
const manifests = new Map<string, AgentManifest>();

// ─── Helpers ─────────────────────────────────────────────────────────────────

function logEvent(msg: AgentMessage): void {
  const line = JSON.stringify({ ...msg, _loggedAt: new Date().toISOString() });
  fs.appendFileSync(LOG_FILE, line + '\n');
}

function getConnectedList(): string {
  return [...agents.keys()].join(', ') || '(none)';
}

/**
 * Send the full capability registry to the orchestrator whenever it changes.
 * The orchestrator uses this to rebuild its AI prompt dynamically — no code
 * changes are needed when a new agent type is added.
 */
function broadcastRegistryUpdate(): void {
  const orchestrator = agents.get('central-orchestrator');
  if (!orchestrator || orchestrator.ws.readyState !== WebSocket.OPEN) return;

  const registry: Record<string, AgentManifest> = {};
  for (const [id, manifest] of manifests) {
    registry[id] = manifest;
  }

  const msg: AgentMessage = {
    type: 'registry_updated',
    agentId: 'event-bus',
    agentType: 'bus',
    timestamp: new Date().toISOString(),
    payload: { registry },
  };
  orchestrator.ws.send(JSON.stringify(msg));
  console.log(`[Bus] 📡 Registry snapshot sent to orchestrator (${manifests.size} manifest(s))`);
}

// ─── Routing Logic ───────────────────────────────────────────────────────────

function routeMessage(msg: AgentMessage): void {
  if (msg.type === 'instruction') {
    if (!msg.targetAgentId) {
      console.warn('[Bus] ⚠ Instruction missing targetAgentId');
      return;
    }
    const target = agents.get(msg.targetAgentId);
    if (target && target.ws.readyState === WebSocket.OPEN) {
      target.ws.send(JSON.stringify(msg));
      console.log(`[Bus]   → Instruction from "${msg.agentId}" routed to "${msg.targetAgentId}"`);
    } else {
      console.warn(`[Bus] ⚠ Target agent "${msg.targetAgentId}" is not connected`);
    }
    return;
  }

  if (msg.type === 'event' && msg.agentId !== 'central-orchestrator') {
    const orchestrator = agents.get('central-orchestrator');
    if (orchestrator && orchestrator.ws.readyState === WebSocket.OPEN) {
      orchestrator.ws.send(JSON.stringify(msg));
    }
  }
}

// ─── WebSocket Server ────────────────────────────────────────────────────────

const wss = new WebSocketServer({ port: PORT });

console.log('');
console.log('╔══════════════════════════════════════════════════╗');
console.log(`║   Orchestration Event Bus                         ║`);
console.log(`║   ws://localhost:${PORT}                           ║`);
console.log('║   Capability Registry: enabled                    ║');
console.log('╚══════════════════════════════════════════════════╝');
console.log('');

wss.on('connection', (ws: WebSocket) => {
  let agentId: string | null = null;

  ws.on('message', (raw: Buffer) => {
    let msg: AgentMessage;
    try {
      msg = JSON.parse(raw.toString()) as AgentMessage;
    } catch {
      console.error('[Bus] Failed to parse message');
      return;
    }

    // ── Registration ──────────────────────────────────────────────────────────
    // Stores the WS connection in the agent registry so messages can be routed.
    if (msg.type === 'register') {
      agentId = msg.agentId;
      agents.set(agentId, {
        ws,
        agentId: msg.agentId,
        agentType: msg.agentType,
        connectedAt: new Date().toISOString(),
      });
      console.log(`[Bus] ✓ Registered  : ${agentId} (${msg.agentType})`);
      console.log(`[Bus]   Active agents: [${getConnectedList()}]`);

      // If the orchestrator just reconnected, re-send the full registry so it
      // can rebuild its AI prompt from currently connected agents.
      if (agentId === 'central-orchestrator' && manifests.size > 0) {
        // Small delay to let the orchestrator finish its own connect setup
        setTimeout(broadcastRegistryUpdate, 200);
      }
      return;
    }

    // ── Capability Manifest ───────────────────────────────────────────────────
    // Stores the agent's self-declared capabilities and notifies the orchestrator.
    // This is the core of the extensibility protocol: adding a new agent with a
    // manifest requires zero changes to the orchestrator or bus code.
    if (msg.type === 'manifest') {
      const manifest = msg.payload['manifest'] as AgentManifest | undefined;
      if (!manifest || !manifest.agentId) {
        console.warn(`[Bus] ⚠ Received malformed manifest from ${msg.agentId}`);
        return;
      }

      manifests.set(manifest.agentId, manifest);
      console.log(`[Bus] 📋 Manifest stored : ${manifest.agentId} v${manifest.version}`);
      console.log(`[Bus]   Events     : ${manifest.events.map((e) => e.name).join(', ')}`);
      console.log(`[Bus]   Instructions: ${manifest.instructions.map((i) => i.name).join(', ')}`);

      // Notify the orchestrator immediately so it can update its AI prompt
      broadcastRegistryUpdate();
      return;
    }

    // ── Log all other messages ────────────────────────────────────────────────
    logEvent(msg);

    // ── Route ─────────────────────────────────────────────────────────────────
    routeMessage(msg);

    // ── Console output ────────────────────────────────────────────────────────
    if (msg.type === 'event') {
      const eventName = (msg.payload['event'] as string) ?? 'unknown';
      console.log(`[Bus] ← Event  : "${msg.agentId}" → "${eventName}"`);
    }
  });

  ws.on('close', () => {
    if (agentId) {
      agents.delete(agentId);
      const hadManifest = manifests.has(agentId);
      manifests.delete(agentId);

      console.log(`[Bus] ✗ Disconnected : ${agentId}`);
      console.log(`[Bus]   Active agents: [${getConnectedList()}]`);

      // Notify orchestrator that this agent's capabilities are no longer available
      if (hadManifest) {
        broadcastRegistryUpdate();
      }
    }
  });

  ws.on('error', (err: Error) => {
    console.error(`[Bus] WS error (${agentId ?? 'unknown'}): ${err.message}`);
  });
});

wss.on('error', (err: Error) => {
  console.error('[Bus] Server error:', err.message);
});

// ─── Stale Connection Cleanup ─────────────────────────────────────────────────

setInterval(() => {
  for (const [id, agent] of agents) {
    if (agent.ws.readyState !== WebSocket.OPEN) {
      agents.delete(id);
      manifests.delete(id);
      console.log(`[Bus] Removed stale connection: ${id}`);
    }
  }
}, 30_000);

console.log('[Bus] Ready — waiting for agents to connect\n');
