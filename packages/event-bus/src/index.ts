import { WebSocketServer, WebSocket } from 'ws';
import * as fs from 'fs';
import * as path from 'path';
import * as dotenv from 'dotenv';

dotenv.config({ path: path.join(process.cwd(), '.env') });

// ─── Config ──────────────────────────────────────────────────────────────────

const PORT = parseInt(process.env['BUS_PORT'] ?? '8765', 10);
const LOG_FILE = path.join(process.cwd(), 'events.log.jsonl');

// ─── Types ───────────────────────────────────────────────────────────────────

interface AgentMessage {
  type: 'register' | 'event' | 'instruction' | 'heartbeat';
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

// ─── Agent Registry ──────────────────────────────────────────────────────────

const agents = new Map<string, ConnectedAgent>();

function logEvent(msg: AgentMessage): void {
  const line = JSON.stringify({ ...msg, _loggedAt: new Date().toISOString() });
  fs.appendFileSync(LOG_FILE, line + '\n');
}

function getConnectedList(): string {
  return [...agents.keys()].join(', ') || '(none)';
}

// ─── Routing Logic ───────────────────────────────────────────────────────────

function routeMessage(msg: AgentMessage): void {
  if (msg.type === 'instruction') {
    // Route instruction to the target agent
    if (!msg.targetAgentId) {
      console.warn('[Bus] ⚠ Instruction missing targetAgentId');
      return;
    }
    const target = agents.get(msg.targetAgentId);
    if (target && target.ws.readyState === WebSocket.OPEN) {
      target.ws.send(JSON.stringify(msg));
      console.log(`[Bus]   → Instruction from ${msg.agentId} routed to ${msg.targetAgentId}`);
    } else {
      console.warn(`[Bus] ⚠ Target agent "${msg.targetAgentId}" is not connected`);
    }
    return;
  }

  if (msg.type === 'event' && msg.agentId !== 'central-orchestrator') {
    // Forward all agent events to the central orchestrator
    const orchestrator = agents.get('central-orchestrator');
    if (orchestrator && orchestrator.ws.readyState === WebSocket.OPEN) {
      orchestrator.ws.send(JSON.stringify(msg));
    }
  }
}

// ─── WebSocket Server ────────────────────────────────────────────────────────

const wss = new WebSocketServer({ port: PORT });

console.log('');
console.log('╔══════════════════════════════════════════╗');
console.log(`║   Orchestration Event Bus                 ║`);
console.log(`║   ws://localhost:${PORT}                   ║`);
console.log('╚══════════════════════════════════════════╝');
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

    // ── Registration ──────────────────────────────────────
    if (msg.type === 'register') {
      agentId = msg.agentId;
      agents.set(agentId, {
        ws,
        agentId: msg.agentId,
        agentType: msg.agentType,
        connectedAt: new Date().toISOString(),
      });
      console.log(`[Bus] ✓ Registered: ${agentId} (${msg.agentType})`);
      console.log(`[Bus]   Active agents: [${getConnectedList()}]`);
      return;
    }

    // ── Log all non-registration messages ─────────────────
    logEvent(msg);

    // ── Route the message ─────────────────────────────────
    routeMessage(msg);

    // ── Console output ────────────────────────────────────
    if (msg.type === 'event') {
      const eventName = (msg.payload['event'] as string) ?? 'unknown';
      console.log(`[Bus] ← Event  : ${msg.agentId} → "${eventName}"`);
    }
  });

  ws.on('close', () => {
    if (agentId) {
      agents.delete(agentId);
      console.log(`[Bus] ✗ Disconnected: ${agentId}`);
      console.log(`[Bus]   Active agents: [${getConnectedList()}]`);
    }
  });

  ws.on('error', (err: Error) => {
    console.error(`[Bus] WS error (${agentId ?? 'unknown'}): ${err.message}`);
  });
});

wss.on('error', (err: Error) => {
  console.error('[Bus] Server error:', err.message);
});

// ─── Stale Connection Cleanup ────────────────────────────────────────────────

setInterval(() => {
  for (const [id, agent] of agents) {
    if (agent.ws.readyState !== WebSocket.OPEN) {
      agents.delete(id);
      console.log(`[Bus] Removed stale connection: ${id}`);
    }
  }
}, 30_000);

console.log('[Bus] Ready — waiting for agents to connect\n');
