// `factory mcp`: a stdio MCP server giving Antigravity sessions fleet messaging (SendMessage,
// ListAgents), reusing superfactory's wake, delivery and fleet listing. Sessions on a worker host
// (--from-host) relay messages for agents on other machines through the primary daemon ([primary]).
import { createInterface } from "node:readline";
import { backendFor } from "./backends/index.js";
import { fleetLines } from "./fleet.js";
import { recipient } from "./hooks/wake.js";
import { primaryFleet, primaryMessage, Unreachable } from "./remote.js";
import { transportFor } from "./transport.js";
import { sameHostTransport, sameHostWakeLock, wake } from "./wake.js";
import type { Workspace } from "./workspace.js";

export type DeliverResult = { ok: true; text: string } | { ok: false; error: string };

export function deliverFleetMessage(
  ws: Workspace,
  from: string,
  toRaw: string,
  text: string,
  opts: { fromHost?: string; waitS?: number } = {},
): DeliverResult {
  const to = recipient(toRaw);
  if (!to) return { ok: false, error: "SendMessage requires a recipient name in `to`." };
  if (!text.trim()) return { ok: false, error: `the message to ${to} has no text, so nothing was delivered.` };
  const agent = ws.config.agents.find((a) => a.name === to);
  if (!agent) {
    const names = ws.config.agents.map((a) => a.name).join(", ");
    return { ok: false, error: `no fleet agent named ${JSON.stringify(to)}; known agents: ${names}` };
  }
  const fromHost = opts.fromHost;
  if (fromHost && agent.host !== fromHost) {
    if (!ws.config.primary)
      return { ok: false, error: `${to} runs on ${agent.host ?? "the primary"}, not ${fromHost}, and [primary] is not configured in factory.toml.` };
    try {
      const r = primaryMessage(ws.config.primary, from, agent.name, text);
      return r.ok ? { ok: true, text: r.text ?? `Delivered to ${agent.name}.` } : { ok: false, error: r.error ?? `delivery to ${agent.name} failed` };
    } catch (e) {
      return { ok: false, error: e instanceof Unreachable ? e.message : (e as Error).message };
    }
  }
  const sameHost = Boolean(fromHost && agent.host === fromHost);
  const t = sameHost ? sameHostTransport(ws, agent) : transportFor(ws, agent);
  const b = backendFor(agent);
  if (!b.deliver)
    return { ok: false, error: `${agent.name} runs on ${b.name}, which does not take delivered messages through factory MCP.` };
  const w = wake(ws, agent, { t, waitS: opts.waitS ?? 60, ...(sameHost ? { lockPath: sameHostWakeLock(ws, agent.name) } : {}) });
  if (w.is === "unknown") return { ok: false, error: `${agent.name}'s session could not be listed (${w.why}), so the message was not delivered. Try again shortly.` };
  if (w.is === "failed") return { ok: false, error: `${agent.name} is off and did not start: ${w.why.replace(/\.$/, "")}. The message was not delivered.` };
  try {
    t.deliver(agent.name, w.s, `Message from ${from}:\n\n${text}`, from);
  } catch (e) {
    return { ok: false, error: `the message to ${agent.name} was not delivered: ${(e as Error).message}` };
  }
  return { ok: true, text: `Delivered to ${agent.name} (${w.s.id ?? "?"})${w.is === "started" ? " after a fresh start" : ""}.` };
}

export function listFleetAgents(ws: Workspace, opts: { fromHost?: string } = {}): string {
  if (opts.fromHost && ws.config.primary) {
    try {
      const lines = primaryFleet(ws.config.primary);
      return lines.join("\n");
    } catch (e) {
      const why = e instanceof Unreachable ? e.message : (e as Error).message;
      return `primary unreachable (${why}); local view:\n${fleetLines(ws).lines.join("\n")}`;
    }
  }
  return fleetLines(ws).lines.join("\n");
}

const TOOLS = [
  {
    name: "SendMessage",
    description: "Send a message to another fleet agent by name (waking it if it is off). Use this to report results, hand off PRs, send review findings, or message the tech lead.",
    inputSchema: {
      type: "object",
      properties: {
        to: { type: "string", description: "Target fleet agent name (e.g. 'niilo', 'winston', 'ada', 'drake')." },
        message: { type: "string", description: "Full message text to deliver to the agent." },
        summary: { type: "string", description: "Optional short one-line summary of the message." },
      },
      required: ["to", "message"],
    },
  },
  {
    name: "ListAgents",
    description: "List all fleet agents and their current live session status across the fleet.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
];

interface RpcReq {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, any>;
}

export function handleMcpRequest(
  ws: Workspace,
  agentName: string,
  fromHost: string | undefined,
  req: RpcReq,
): Record<string, unknown> | null {
  if (req.id === undefined) return null; // notification
  const ok = (result: unknown) => ({ jsonrpc: "2.0", id: req.id, result });
  const err = (code: number, message: string) => ({ jsonrpc: "2.0", id: req.id, error: { code, message } });
  switch (req.method) {
    case "server/discover":
      return ok({});
    case "initialize":
      return ok({
        protocolVersion: typeof req.params?.protocolVersion === "string" ? req.params.protocolVersion : "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "factory", version: "0.1.0" },
      });
    case "ping":
      return ok({});
    case "tools/list":
      return ok({ tools: TOOLS });
    case "tools/call": {
      const name = String(req.params?.name ?? "");
      const a = (req.params?.arguments && typeof req.params.arguments === "object" ? req.params.arguments : {}) as Record<string, unknown>;
      if (name === "SendMessage") {
        const to = typeof a.to === "string" ? a.to : "";
        const message = typeof a.message === "string" ? a.message : "";
        const r = deliverFleetMessage(ws, agentName, to, message, { fromHost });
        return ok({ content: [{ type: "text", text: r.ok ? r.text : r.error }], ...(r.ok ? {} : { isError: true }) });
      }
      if (name === "ListAgents") {
        const text = listFleetAgents(ws, { fromHost });
        return ok({ content: [{ type: "text", text }] });
      }
      return ok({ content: [{ type: "text", text: `unknown tool: ${name}` }], isError: true });
    }
    default:
      return err(-32601, `method not found: ${String(req.method)}`);
  }
}

export function serveMcp(
  ws: Workspace,
  agentName: string,
  fromHost?: string,
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
): Promise<void> {
  return new Promise((resolve) => {
    const rl = createInterface({ input, crlfDelay: Infinity });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      let req: RpcReq;
      try {
        req = JSON.parse(line) as RpcReq;
      } catch {
        return;
      }
      const reply = handleMcpRequest(ws, agentName, fromHost, req);
      if (reply) output.write(JSON.stringify(reply) + "\n");
    });
    rl.on("close", () => resolve());
  });
}
