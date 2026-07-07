import WebSocket from 'ws';

// ─── Manifest Types ───────────────────────────────────────────────────────────
// These types define what an agent CAN DO — its events and accepted instructions.
// Inspired by the A2A (Agent-to-Agent) Agent Card pattern.
// Agents declare their manifests once; the orchestrator discovers them at runtime.

export interface EventSchema {
  /** Dot-notation event name, e.g. "email.received" */
  name: string;
  /** Human-readable description for the AI orchestrator */
  description: string;
  /** Field name → type description (informational, used in AI prompt) */
  schema: Record<string, string>;
}

export interface InstructionParameter {
  type: string;
  description: string;
  required?: boolean;
}

export interface InstructionSchema {
  /** Instruction type name that orchestrator must use in structured.type */
  name: string;
  /** Human-readable description so the AI knows when to use this instruction */
  description: string;
  parameters: Record<string, InstructionParameter>;
}

export interface AgentManifest {
  agentId: string;
  agentType: string;
  /** Semantic version of this agent */
  version: string;
  /** What this agent does — shown to the orchestrator AI as context */
  description: string;
  /** Events this agent emits */
  events: EventSchema[];
  /** Instructions this agent accepts from the orchestrator */
  instructions: InstructionSchema[];
}

// ─── Protocol Types ───────────────────────────────────────────────────────────

export interface AgentMessage {
  type: 'register' | 'event' | 'instruction' | 'heartbeat' | 'manifest' | 'registry_updated';
  agentId: string;
  agentType: string;
  targetAgentId?: string;
  timestamp: string;
  payload: Record<string, unknown>;
}

export interface OrchestrationClientOptions {
  agentId: string;
  agentType: string;
  /** Defaults to BUS_URL env var or ws://localhost:8765 */
  busUrl?: string;
  /**
   * Capability manifest for this agent.
   * agentId and agentType are filled automatically — only supply the rest.
   * Declaring a manifest enables dynamic orchestrator discovery: no code changes
   * are needed in the orchestrator or bus when this agent is added or updated.
   */
  manifest?: Omit<AgentManifest, 'agentId' | 'agentType'>;
}

type InstructionHandler = (msg: AgentMessage) => void | Promise<void>;

// ─── Client ──────────────────────────────────────────────────────────────────

export class OrchestrationClient {
  private ws: WebSocket | null = null;
  private readonly agentId: string;
  private readonly agentType: string;
  private readonly busUrl: string;
  private readonly handlers: InstructionHandler[] = [];
  private readonly manifest: AgentManifest | null;
  private connected = false;

  constructor(options: OrchestrationClientOptions) {
    this.agentId   = options.agentId;
    this.agentType = options.agentType;
    this.busUrl    = options.busUrl ?? process.env['BUS_URL'] ?? 'ws://localhost:8765';
    this.manifest  = options.manifest
      ? { agentId: this.agentId, agentType: this.agentType, ...options.manifest }
      : null;
  }

  // ── Public API ──────────────────────────────────────────────────────────────

  /** Connect to the event bus. Resolves on first successful connection.
   *  Auto-reconnects indefinitely on disconnect. */
  connect(): Promise<void> {
    return new Promise<void>((resolve) => {
      let resolved = false;

      const attempt = () => {
        console.log(`[SDK:${this.agentId}] Connecting to bus at ${this.busUrl}...`);
        this.ws = new WebSocket(this.busUrl);

        this.ws.once('open', () => {
          this.connected = true;

          // Step 1: register (establishes the WS slot in the bus registry)
          this.sendRaw({
            type: 'register',
            agentId: this.agentId,
            agentType: this.agentType,
            timestamp: new Date().toISOString(),
            payload: {},
          });

          // Step 2: send capability manifest if declared
          // The bus stores this and broadcasts it to the orchestrator, which
          // then auto-discovers this agent without any code changes.
          if (this.manifest) {
            this.sendRaw({
              type: 'manifest',
              agentId: this.agentId,
              agentType: this.agentType,
              timestamp: new Date().toISOString(),
              payload: { manifest: this.manifest },
            });
            console.log(`[SDK:${this.agentId}] ✓ Connected, registered, and manifest sent`);
            console.log(`[SDK:${this.agentId}]   Declared ${this.manifest.events.length} event(s), ${this.manifest.instructions.length} instruction type(s)`);
          } else {
            console.log(`[SDK:${this.agentId}] ✓ Connected and registered (no manifest)`);
          }

          if (!resolved) {
            resolved = true;
            resolve();
          }
        });

        this.ws.on('message', (data: Buffer) => {
          try {
            const msg = JSON.parse(data.toString()) as AgentMessage;
            if (msg.type === 'instruction' && msg.targetAgentId === this.agentId) {
              this.handlers.forEach((h) => h(msg));
            }
          } catch {
            // ignore malformed messages
          }
        });

        this.ws.on('close', () => {
          this.connected = false;
          console.log(`[SDK:${this.agentId}] Disconnected. Reconnecting in 5s...`);
          setTimeout(attempt, 5000);
        });

        this.ws.on('error', (err: Error) => {
          // 'close' fires after 'error', so we let the close handler retry
          console.error(`[SDK:${this.agentId}] WS error: ${err.message}`);
        });
      };

      attempt();
    });
  }

  /** Emit an event to the orchestration bus */
  emit(eventType: string, data: Record<string, unknown> = {}): void {
    this.sendRaw({
      type: 'event',
      agentId: this.agentId,
      agentType: this.agentType,
      timestamp: new Date().toISOString(),
      payload: { event: eventType, ...data },
    });
  }

  /** Register a handler for instructions sent by the central orchestrator */
  onInstruction(handler: InstructionHandler): void {
    this.handlers.push(handler);
  }

  disconnect(): void {
    this.ws?.close();
  }

  // ── Internals ───────────────────────────────────────────────────────────────

  private sendRaw(msg: AgentMessage): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    } else {
      console.warn(`[SDK:${this.agentId}] Cannot send — not connected`);
    }
  }
}
