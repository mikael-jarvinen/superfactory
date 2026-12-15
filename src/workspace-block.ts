// What config knows and instructions should not have to repeat: the human's name, where the workspace
// and the checkouts are, and whether an agent may change what is the human's own. It opens every
// session's appended system prompt, so a brief or a skill can say "the human" or "the web checkout"
// and hold no name and no path.
import type { Agent } from "./config.js";
import type { Workspace } from "./workspace.js";

// Who reads the block: an agent, or a watcher's disposable session, which is on this machine.
export type Reader = Pick<Agent, "role" | "host"> | { role: "watcher"; host?: undefined };

export function workspaceBlock(ws: Workspace, who: Reader): string {
  const { name, agentsMayChangeCheckouts } = ws.config.human;
  const out = [
    "# This workspace",
    `The human you work for is ${name}. Where your instructions say "the human", they mean ${name}. ` +
      "A dated quote in your instructions is from the person who wrote them, who may be someone else.",
  ];
  // a path is one machine's, so a session elsewhere is told which, and not where this workspace is
  const where = (host: string | undefined) => (host === who.host ? "" : host ? ` on the machine ${host}` : " on the factory's main machine");
  const repos = Object.values(ws.config.repos);
  if (!who.host) out.push(`The workspace is ${ws.dir}.`);
  if (repos.length)
    out.push(`${name}'s own checkouts, by the key your instructions use:\n\n` + repos.map((r) => `- ${r.key}: ${r.remote}, at ${r.path}${where(r.host)}`).join("\n"));
  const slots = Object.values(ws.config.stacks).flatMap((s) => s.reserve.map((n) => `${s.key} slot ${n}`));
  if (slots.length) out.push(`${name}'s own stacks are the reserved slots: ${slots.join(", ")}.`);

  const theirs = [...(repos.length ? [`${name}'s checkouts`] : []), ...(slots.length ? [`${name}'s own stacks`] : [])];
  if (theirs.length && !agentsMayChangeCheckouts)
    out.push(`Never change ${theirs.join(" or ")}. Read them, and work in a worktree of your own. ` +
      "A worktree made from a checkout is fine: every builder's is one.");
  // the other roles' own instructions say what they may do
  else if (theirs.length && (who.role === "builder" || who.role === "lead"))
    out.push(`You may update ${theirs.join(" and ")} when your work needs it, on three conditions. ` +
      'Stash any uncommitted change first (`git stash push -m "<TICKET>"`) and never discard it. ' +
      "Report what was stashed, by file name, and whether it reapplied. " +
      "Print no config or env value from them, the stash included.");
  return `<!-- factory.toml -->\n${out.join("\n\n")}\n`;
}
