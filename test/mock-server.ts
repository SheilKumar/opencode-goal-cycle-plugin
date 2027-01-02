import { setup, type ServerContext } from "../src/server.ts";
import { loadGoal } from "../src/state.ts";
import type { GoalCycleState } from "../src/types.ts";
import { MemoryStorage } from "./helpers.ts";

export interface MockPromptCall {
  sessionID: string;
  text: string;
  delivery?: "steer" | "queue" | null;
  files?: unknown;
}

export interface MockSyntheticCall {
  sessionID: string;
  text: string;
  description?: string | null;
  metadata?: Record<string, unknown>;
}

export type MockIdleBackground = {
  kind: "subagent" | "shell" | "image" | "video" | "codemode";
  sessionID: string;
  childSessionID?: string;
  agent?: string;
  description?: string;
  shellID?: string;
  command?: string;
};

type StreamEvent = { type: string; data: Record<string, unknown> };
type RpcHandler = (input: unknown, context: { signal: AbortSignal; error: (...args: unknown[]) => never }) => Promise<unknown>;

export interface MockRpcRegistration {
  definition: any;
  handlers: Record<string, RpcHandler> | null;
}

export interface MockRpcEvent {
  rpcID: string;
  name: string;
  data: any;
}

interface StreamWaiter {
  resolve: (result: IteratorResult<StreamEvent>) => void;
}

class MockEventBus {
  private readonly subscribers = new Set<(event: StreamEvent) => void>();
  subscriberCount = 0;
  closedCount = 0;

  subscribe(options?: { types?: readonly string[]; signal?: AbortSignal }): AsyncIterable<StreamEvent> {
    const types = options?.types;
    const queue: StreamEvent[] = [];
    let waiter: StreamWaiter | null = null;
    let closed = false;

    const close = () => {
      if (closed) return;
      closed = true;
      this.closedCount += 1;
      this.subscribers.delete(push);
      if (waiter) {
        const pending = waiter;
        waiter = null;
        pending.resolve({ value: undefined, done: true });
      }
    };
    const push = (event: StreamEvent) => {
      if (closed) return;
      if (types && !types.includes(event.type)) return;
      if (waiter) {
        const pending = waiter;
        waiter = null;
        pending.resolve({ value: event, done: false });
      } else {
        queue.push(event);
      }
    };

    this.subscriberCount += 1;
    this.subscribers.add(push);
    options?.signal?.addEventListener("abort", close, { once: true });

    return {
      [Symbol.asyncIterator](): AsyncIterator<StreamEvent> {
        return {
          next: (): Promise<IteratorResult<StreamEvent>> => {
            if (queue.length > 0) return Promise.resolve({ value: queue.shift() as StreamEvent, done: false });
            if (closed) return Promise.resolve({ value: undefined, done: true });
            return new Promise<IteratorResult<StreamEvent>>((resolve) => {
              waiter = { resolve };
            });
          },
          return: (): Promise<IteratorResult<StreamEvent>> => {
            close();
            return Promise.resolve({ value: undefined, done: true });
          },
        };
      },
    };
  }

  emit(event: StreamEvent): void {
    for (const push of [...this.subscribers]) push(event);
  }
}

export function wait(ms = 0): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function defaultAgent(id: string) {
  return {
    id,
    name: id,
    request: { settings: {}, headers: {}, body: {} },
    mode: "primary",
    hidden: false,
    permissions: [
      { action: "*", resource: "*", effect: "allow" },
      { action: "read", resource: "*.env", effect: "ask" },
    ] as Array<{ action: string; resource: string; effect: string }>,
  };
}

export interface MockSessionApi {
  prompt: (input: MockPromptCall) => Promise<unknown>;
  synthetic: (input: MockSyntheticCall) => Promise<unknown>;
  get: (input: { sessionID: string }) => Promise<{ id: string; agent?: string }>;
}

export interface MockServer {
  storage: MemoryStorage;
  /** Swappable session API so tests can gate prompt delivery or session/agent lookups. */
  mockSession: MockSessionApi;
  agents: Map<string, any>;
  commands: Map<string, any>;
  tools: Map<string, any>;
  /** Legacy primary (`goal-cycle`) definition/handlers kept for existing tests. */
  rpcDefinition: any;
  rpcHandlers: Record<string, RpcHandler> | null;
  /** All RPC registrations keyed by RPC id (last registration wins, like the host registry). */
  rpcRegistrations: Map<string, MockRpcRegistration>;
  /** All RPC event emits with their RPC id + event name. */
  rpcEvents: MockRpcEvent[];
  /** Legacy `goal-cycle` event emits (`{ name, data }`) kept for existing tests. */
  rpcEmits: Array<{ name: string; data: any }>;
  /** When set, every RPC event emit rejects (to test best-effort event publishing). */
  rpcEmitError: Error | null;
  prompts: MockPromptCall[];
  synthetics: MockSyntheticCall[];
  promptError: Error | null;
  syntheticError: Error | null;
  hooks: Map<string, Array<(event: any) => Promise<void> | void>>;
  instructions: Map<string, Map<string, unknown>>;
  instructionCalls: Array<{ op: "put" | "remove"; sessionID: string; key: string; value?: unknown }>;
  sessionAgents: Map<string, string>;
  disposed: string[];
  bus: MockEventBus;
  ctx: ServerContext;
}

export function createMockServer(): MockServer {
  const storage = new MemoryStorage();
  const bus = new MockEventBus();

  const mock: MockServer = {
    storage,
    mockSession: {
      prompt: async (input: MockPromptCall) => {
        if (mock.promptError) throw mock.promptError;
        mock.prompts.push({
          sessionID: input.sessionID,
          text: input.text,
          delivery: input.delivery,
          files: input.files,
        });
        return { id: "inbox-user" };
      },
      synthetic: async (input: MockSyntheticCall) => {
        if (mock.syntheticError) throw mock.syntheticError;
        mock.synthetics.push({
          sessionID: input.sessionID,
          text: input.text,
          description: input.description,
          metadata: input.metadata,
        });
        return { id: "inbox-synthetic" };
      },
      get: async ({ sessionID }: { sessionID: string }) => ({
        id: sessionID,
        agent: mock.sessionAgents.get(sessionID),
      }),
    },
    agents: new Map(),
    commands: new Map(),
    tools: new Map(),
    rpcDefinition: null,
    rpcHandlers: null,
    rpcRegistrations: new Map(),
    rpcEvents: [],
    rpcEmits: [],
    rpcEmitError: null,
    prompts: [],
    synthetics: [],
    promptError: null,
    syntheticError: null,
    hooks: new Map(),
    instructions: new Map(),
    instructionCalls: [],
    sessionAgents: new Map(),
    disposed: [],
    bus,
    ctx: null as never,
  };

  const ctx = {
    options: {},
    agent: {
      transform: async (callback: (editor: any) => void) => {
        const editor = {
          list: () => [...mock.agents.values()],
          get: (id: string) => mock.agents.get(id),
          default: () => undefined,
          update: (id: string, update: (agent: any) => void) => {
            let agent = mock.agents.get(id);
            if (!agent) {
              agent = defaultAgent(id);
              mock.agents.set(id, agent);
            }
            update(agent);
          },
          remove: (id: string) => {
            mock.agents.delete(id);
          },
        };
        callback(editor);
        return {
          dispose: async () => {
            mock.disposed.push("agent");
          },
        };
      },
    },
    command: {
      transform: async (callback: (editor: any) => void) => {
        const editor = {
          add: (definition: any) => {
            mock.commands.set(definition.name, definition);
          },
        };
        callback(editor);
        return {
          dispose: async () => {
            mock.disposed.push("command");
          },
        };
      },
    },
    tool: {
      transform: async (callback: (editor: any) => void) => {
        const editor = {
          list: () => [...mock.tools.values()],
          get: (name: string) => mock.tools.get(name),
          namespace: () => undefined,
          add: (tool: any) => {
            mock.tools.set(tool.name, tool);
          },
          update: () => undefined,
          remove: (name: string) => {
            mock.tools.delete(name);
          },
        };
        callback(editor);
        return {
          dispose: async () => {
            mock.disposed.push("tool");
          },
        };
      },
    },
    rpc: {
      register: async (definition: any, handlers: Record<string, RpcHandler>) => {
        mock.rpcRegistrations.set(definition.id, { definition, handlers });
        if (!mock.rpcDefinition || definition.id === "goal-cycle") {
          mock.rpcDefinition = definition;
          mock.rpcHandlers = handlers;
        }
        return {
          events: {
            emit: async (name: string, data: any) => {
              if (mock.rpcEmitError) throw mock.rpcEmitError;
              mock.rpcEvents.push({ rpcID: definition.id, name, data });
              if (definition.id === "goal-cycle") {
                mock.rpcEmits.push({ name, data });
              }
            },
          },
          dispose: async () => {
            mock.rpcRegistrations.delete(definition.id);
            mock.disposed.push("rpc");
          },
        };
      },
    },
    storage: {
      get: (key: string) => storage.get(key),
      set: (key: string, value: unknown) => storage.set(key, value),
      remove: (key: string) => storage.remove(key),
    },
    session: {
      prompt: (input: MockPromptCall) => mock.mockSession.prompt(input),
      synthetic: (input: MockSyntheticCall) => mock.mockSession.synthetic(input),
      get: (input: { sessionID: string }) => mock.mockSession.get(input),
      hook: async (name: string, callback: (event: any) => Promise<void> | void) => {
        const list = mock.hooks.get(name) ?? [];
        list.push(callback);
        mock.hooks.set(name, list);
        return {
          dispose: async () => {
            mock.disposed.push("session.hook");
            const entries = mock.hooks.get(name) ?? [];
            mock.hooks.set(
              name,
              entries.filter((entry) => entry !== callback),
            );
          },
        };
      },
      instructions: {
        entry: {
          put: async (input: { sessionID: string; key: string; value: unknown }) => {
            mock.instructionCalls.push({ op: "put", ...input });
            let entries = mock.instructions.get(input.sessionID);
            if (!entries) {
              entries = new Map();
              mock.instructions.set(input.sessionID, entries);
            }
            entries.set(input.key, input.value);
          },
          remove: async (input: { sessionID: string; key: string }) => {
            mock.instructionCalls.push({ op: "remove", ...input });
            mock.instructions.get(input.sessionID)?.delete(input.key);
          },
          list: async ({ sessionID }: { sessionID: string }) => {
            const entries = mock.instructions.get(sessionID) ?? new Map();
            return [...entries.entries()].map(([key, value]) => ({ key, value }));
          },
        },
      },
    },
    event: {
      subscribe: (options?: { types?: readonly string[]; signal?: AbortSignal }) => bus.subscribe(options),
    },
  };

  mock.ctx = ctx as unknown as ServerContext;
  return mock;
}

export interface RunningServer {
  mock: MockServer;
  cleanup: () => Promise<void>;
  emitEvent: (event: StreamEvent) => Promise<void>;
  emitIdle: (sessionID: string, background?: MockIdleBackground[]) => Promise<void>;
  callCommand: (
    name: string,
    input: { sessionID: string; text: string; delivery?: "steer" | "queue" },
  ) => Promise<void>;
  callTool: (
    name: string,
    input: unknown,
    callContext?: { sessionID?: string; agent?: string },
  ) => Promise<{ content?: unknown; metadata?: Record<string, unknown> }>;
  callRpc: {
    (method: string, input: unknown): Promise<any>;
    (rpcID: string, method: string, input: unknown): Promise<any>;
  };
  currentGoal: (sessionID: string) => Promise<GoalCycleState | null>;
  instructionsText: (sessionID: string) => string | undefined;
}

/** Run the real server plugin `setup` against a mock context. */
export async function startServer(options: Record<string, unknown> = {}): Promise<RunningServer> {
  const mock = createMockServer();
  (mock.ctx as unknown as { options: Record<string, unknown> }).options = options;
  const cleanup = await setup(mock.ctx);

  const emitEvent = async (event: StreamEvent): Promise<void> => {
    mock.bus.emit(event);
    await wait(0);
    await wait(0);
  };

  const emitIdle = async (sessionID: string, background: MockIdleBackground[] = []): Promise<void> => {
    const callbacks = [...(mock.hooks.get("experimental.idle") ?? [])];
    for (const callback of callbacks) {
      await callback({ sessionID, background });
    }
    await wait(0);
  };

  const callCommand = async (
    name: string,
    input: { sessionID: string; text: string; delivery?: "steer" | "queue" },
  ): Promise<void> => {
    const definition = mock.commands.get(name);
    if (!definition) throw new Error(`Command not registered: ${name}`);
    await definition.execute({
      sessionID: input.sessionID,
      prompt: { text: input.text },
      delivery: input.delivery ?? "queue",
    });
  };

  const callTool = async (
    name: string,
    input: unknown,
    callContext: { sessionID?: string; agent?: string } = {},
  ): Promise<{ content?: unknown; metadata?: Record<string, unknown> }> => {
    const tool = mock.tools.get(name);
    if (!tool) throw new Error(`Tool not registered: ${name}`);
    const hasAgent = Object.prototype.hasOwnProperty.call(callContext, "agent");
    const agent = hasAgent ? callContext.agent : "build";
    return tool.execute(input, {
      sessionID: callContext.sessionID ?? "ses_server",
      ...(agent !== undefined ? { agent } : {}),
      messageID: "msg_1",
      id: "call_1",
      signal: new AbortController().signal,
      progress: async () => undefined,
      codemode: false,
      tool: { call: async () => ({}) },
    });
  };

  const callRpc = async (...args: unknown[]): Promise<any> => {
    let rpcID = "goal-cycle";
    let method: string;
    let input: unknown;
    if (args.length >= 3) {
      rpcID = String(args[0]);
      method = String(args[1]);
      input = args[2];
    } else {
      method = String(args[0]);
      input = args[1];
    }
    const registration = mock.rpcRegistrations.get(rpcID);
    const handlers =
      registration?.handlers ?? (rpcID === "goal-cycle" ? mock.rpcHandlers : null);
    const handler = handlers?.[method];
    if (!handler) throw new Error(`RPC method not registered: ${rpcID}/${method}`);
    return handler(input, {
      signal: new AbortController().signal,
      error: () => {
        throw new Error("unexpected rpc error factory call");
      },
    });
  };

  return {
    mock,
    cleanup,
    emitEvent,
    emitIdle,
    callCommand,
    callTool,
    callRpc,
    currentGoal: (sessionID: string) => loadGoal(mock.storage, sessionID),
    instructionsText: (sessionID: string) => {
      const value = mock.instructions.get(sessionID)?.get("goal-cycle");
      return typeof value === "string" ? value : undefined;
    },
  };
}
