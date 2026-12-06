// Bringing up an agent whose session is off. A start is always a new conversation, with the model,
// effort, window and brief the config gives now: an old conversation is never resumed or
// respawned, as it would come back on the command line, model and context it started with. The
// agent's CLAUDE.md is the way back into its work. A message to a session that is off is not
// queued, so the session is started before the message goes.
//
// A lead, reviewer or assistant starts in its role's cwd with its role's first prompt. A builder or
// designer works on an item, and starts fresh on it through `factory dispatch`, so wake starts
// neither and says that command instead.
//
// A start is listed live within a few seconds, and on a host its Remote Control name takes up to
// 10 s more to be addressable from another machine, hence WAKE_SETTLE_S.
import type { Agent } from "./config.js";
import { closeSync } from "node:fs";
import { join } from "node:path";
import { findSession, type Session } from "./fleet.js";
import { assistantPrompt, launch, leadPrompt, reviewerPrompt, roleAppendix, roleOf, START_LOCK_WAIT_MS, startLock } from "./launch.js";
import { tryLock, withLock } from "./tickets/lock.js";
import { freshCommand } from "./stopped.js";
import { ask, CHILD_SLACK_MS, Unreachable } from "./remote.js";
import { LISTING_TIMEOUT_MS } from "./backends/claude.js";
import { localFor, type Transport, transportFor } from "./transport.js";
import { FactoryError, sleep } from "./util.js";
import type { Workspace } from "./workspace.js";

export const WAKE_SETTLE_S = 15;

export type Woken =
  | { is: "live"; s: Session }
  | { is: "started"; s: Session }
  // fresh: the command that starts it, when wake does not (a builder or designer)
  | { is: "failed"; why: string; fresh?: string }
  // the sessions could not be listed
  | { is: "unknown"; why: string };

export interface WakeOptions {
  t?: Transport;
  // How long to wait for the new session to be listed live.
  waitS?: number;
  pollMs?: number;
  // Epoch ms by which wake must have answered, for a caller with a timeout (the hook). No step
  // starts that could run past it; running out of time is failed, with why.
  deadline?: number;
  // Alternate lock path, e.g. for same-host daemon wakes so start-<name>.lock is never held
  // across a synchronous POST /agents/<name>/start to a daemon sharing ws.runDir.
  lockPath?: string;
}

// Separate lock for same-host worker wakes so start-<name>.lock is never held while calling
// POST /agents/<name>/start on the daemon sharing ws.runDir (preventing self-deadlock if the
// daemon also takes startLock).
export const sameHostWakeLock = (ws: Workspace, name: string) => join(ws.runDir, `wake-${name}.lock`);

// Transport for a same-host peer wake/delivery on a worker machine (`fromHost === agent.host`).
// Listings and deliveries stay local (instant, no daemon token/hash/config-drift dependency, and
// local deliver never eats into WAKE_HOOK_TIMEOUT_S). Starting an off peer tries the host daemon
// first so daemon env (gitEnv, clean process.env) is applied and caller env vars are not leaked;
// if the daemon is not self-reachable from this worker session (missing/unreadable token_file or
// hash_files, network error, 401, or 409 config drift), it falls back to localFor under startLock,
// re-checking whether the agent became live while waiting for startLock so a concurrent local start
// never produces a duplicate session. An explicit daemon start failure (other non-2xx such as
// HTTP 500) is surfaced as a FactoryError so wake() reports "failed" instead of silently returning
// "unknown".
export function sameHostTransport(ws: Workspace, agent: Agent): Transport {
  const loc = localFor(agent.backend);
  if (!agent.host) return loc;
  const rem = transportFor(ws, agent);
  return {
    ...loc,
    start(req) {
      const t0 = Date.now();
      try {
        return rem.start(req);
      } catch (e) {
        if (e instanceof Unreachable) {
          if (e.httpStatus === undefined || e.httpStatus === 401 || e.httpStatus === 409) {
            const remaining = req.timeoutMs !== undefined ? req.timeoutMs - (Date.now() - t0) : undefined;
            if (remaining !== undefined && remaining < 1_000) {
              throw new FactoryError(`host ${agent.host} daemon unreachable (${e.why}) and out of time for local fallback`);
            }
            return withLock(startLock(ws, agent.name), () => {
              const live = ask(() => findSession(loc, agent.name));
              if (live instanceof Unreachable) throw live;
              if (loc.alive(live)) return live.id ?? "?";
              const left = req.timeoutMs !== undefined ? req.timeoutMs - (Date.now() - t0) : undefined;
              if (left !== undefined && left < 1_000) {
                throw new FactoryError(`host ${agent.host} daemon unreachable (${e.why}) and out of time for local fallback`);
              }
              return loc.start(left !== undefined ? { ...req, timeoutMs: left } : req);
            }, remaining ?? START_LOCK_WAIT_MS);
          }
          throw new FactoryError(`host ${agent.host} daemon failed to start ${agent.name}: ${e.why}`);
        }
        throw e;
      }
    },
  };
}

// Transport and wake options for a caller that may be running on a worker host (`fromHost`).
// When the recipient is on the same host, listings and deliveries stay local, starts go through the
// host daemon with local fallback, and the wake lock is separate from startLock.
export function wakeFor(
  ws: Workspace,
  agent: Agent,
  fromHost: string | undefined,
): { t: Transport; wakeOpts: Pick<WakeOptions, "t" | "lockPath"> } {
  const sameHost = Boolean(fromHost && agent.host === fromHost);
  const t = sameHost ? sameHostTransport(ws, agent) : transportFor(ws, agent);
  return { t, wakeOpts: { t, ...(sameHost ? { lockPath: sameHostWakeLock(ws, agent.name) } : {}) } };
}

// The first prompt of a session wake may start, or null for a role that starts on an item.
export function firstPrompt(ws: Workspace, agent: Agent): string | null {
  switch (agent.role) {
    case "lead": return leadPrompt(ws);
    case "reviewer": return reviewerPrompt(ws);
    case "assistant": return assistantPrompt(ws);
    default: return null;
  }
}

// Under the agent's start lock (launch.ts), the check for a live session included: a second wake
// while the first one's start is under way waits for it and then finds it live, never starting a
// second session under the same name.
export function wake(ws: Workspace, agent: Agent, o: WakeOptions = {}): Woken {
  const left = () => (o.deadline ?? Infinity) - Date.now();
  const lock = o.lockPath ?? startLock(ws, agent.name);
  let fd: number | null;
  try {
    while ((fd = tryLock(lock)) === null) {
      if (left() < 1000) return { is: "failed", why: `another start of ${agent.name} is under way; out of time waiting for it` };
      sleep(50);
    }
  } catch (e) {
    if (e instanceof FactoryError) return { is: "failed", why: e.message };
    throw e;
  }
  try {
    return wakeLocked(ws, agent, o, left);
  } finally {
    closeSync(fd);
  }
}

function wakeLocked(ws: Workspace, agent: Agent, o: WakeOptions, left: () => number): Woken {
  const t = o.t ?? transportFor(ws, agent);
  // A listing that cannot be had, a local one that timed out included, leaves the recipient unknown.
  const live = ask(() => findSession(t, agent.name));
  if (live instanceof Unreachable) return { is: "unknown", why: live.brief };
  if (t.alive(live)) return { is: "live", s: live };
  const prompt = firstPrompt(ws, agent);
  if (prompt === null)
    return { is: "failed", fresh: freshCommand(agent), why: `a ${agent.role} starts fresh on its item: \`${freshCommand(agent)}\`` };
  // the start, then listings until it is up, each up to LISTING_TIMEOUT_MS
  const waitMs = left() - 2 * LISTING_TIMEOUT_MS;
  // a request to a host is given its child's slack on top of its own timeout (remote.ts)
  if (waitMs < (agent.host ? CHILD_SLACK_MS : 0) + 1000) return { is: "failed", why: `out of time before starting ${agent.name}` };
  let s: Session;
  try {
    const appendix = roleAppendix(ws, agent);
    const waitS = Math.min(o.waitS ?? 90, waitMs / 1000);
    const bounded = left() !== Infinity;
    s = launch(ws, agent, roleOf(ws, agent).cwd as string, prompt, appendix, undefined, t,
      { waitS, pollMs: o.pollMs, lastPollAt: bounded ? Date.now() + waitMs : Infinity, locked: true, ...(bounded ? { startMs: waitMs } : {}) });
  } catch (e) {
    // a start whose listing could not be had after it (launch.ts); a start refused is failed
    if (e instanceof Unreachable) return { is: "unknown", why: e.message };
    if (e instanceof FactoryError) return { is: "failed", why: e.message };
    throw e;
  }
  return { is: "started", s };
}

export const startedLine = (name: string, id: string | undefined) => `${name} was off; started a fresh session (${id ?? "?"})`;
