import WebSocket from 'ws';

// ─── Types ───────────────────────────────────────────────────────────────────

export interface AgentMessage {
  type: 'register' | 'event' | 'instruction' | 'heartbeat';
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
}

type InstructionHandler = (msg: AgentMessage) => void | Promise<void>;

// ─── Client ──────────────────────────────────────────────────────────────────

export class OrchestrationClient {
  private ws: WebSocket | null = null;
  private readonly agentId: string;
  private readonly agentType: string;
  private readonly busUrl: string;
  private readonly handlers: InstructionHandler[] = [];
  private connected = false;

  constructor(options: OrchestrationClientOptions) {
    this.agentId = options.agentId;
    this.agentType = options.agentType;
    this.busUrl = options.busUrl ?? process.env['BUS_URL'] ?? 'ws://localhost:8765';
  }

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
          // Send registration handshake
          this.sendRaw({
            type: 'register',
            agentId: this.agentId,
            agentType: this.agentType,
            timestamp: new Date().toISOString(),
            payload: {},
          });
          console.log(`[SDK:${this.agentId}] ✓ Connected and registered`);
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

  private sendRaw(msg: AgentMessage): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    } else {
      console.warn(`[SDK:${this.agentId}] Cannot send — not connected`);
    }
  }
}
