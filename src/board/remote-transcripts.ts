// Another host's transcripts, for the board's analytics (analytics.ts). The sessions of an agent with
// a `host` write their transcripts on that machine, so the board asks it over ssh, as the factory's
// heartbeat already does: `ssh <dest> python3 -`, with the script below on stdin. Python, as the
// host's daemon runs node from its own install and a non-interactive ssh shell may not have it on
// PATH, while python3 is there.
//
// The script is given the cwds whose transcripts are wanted, the earliest time a call could count,
// and how far into each file the board has read already. For each cwd it lists the transcripts in
// that cwd's projects/ dir (and its realpath's), each with its subagents' under
// <session>/subagents/, leaving out any last written before that time, and it sends back each file's
// lines after its offset, up to the last whole line. Of those lines it keeps only what the board
// reads, the session name and each assistant call's id, time and usage, so the bulk of a transcript
// never crosses the network: for the weekly usage (weekly.ts) also each call's model and hour-long
// cache writes, and the reset a call the weekly limit refused named. A file shorter than its offset
// was rewritten, and is sent from its start. With `all`, every projects/ dir is listed too, under
// "*", and a file listed twice is sent once.
//
// Measured with 3.1 GB of transcripts, 3,834 files in the fleet's cwds: the first read takes 8 s and
// sends 38 MB, and each read after it 0.35 s, almost all of it the listing. The board reads in the
// background (server.ts), so neither holds up a request.
import { spawn } from "node:child_process";

export interface RemoteLinkState {
  off: number;
  ids: string[];
}

export interface RemoteLinkUpdate extends RemoteLinkState {
  reset: boolean;
}

export interface RemoteQuery {
  cwds: string[];
  since: number;
  offsets: Record<string, number>;
  // Also every projects/ dir, listed under "*", leaving out files last written before this time.
  all?: number;
  // Already-scanned Antigravity subagent link state per file, so warm polls never re-read from byte 0.
  links?: Record<string, RemoteLinkState>;
}

export interface RemoteFile {
  p: string;
  subs: string[];
}

export interface RemoteRead {
  listing: Record<string, RemoteFile[]>;
  data: Record<string, { off: number; reset: boolean; lines: string[] }>;
  // Newly scanned Antigravity subagent link state per file (omitted when nothing changed).
  links?: Record<string, RemoteLinkUpdate>;
}

// Runs the script on the host and resolves to what it printed.
export type Runner = (script: string) => Promise<string>;

export const PROBE = String.raw`
import base64, json, os, re, sys

def agy_enabled():
    return bool(os.environ.get("SF_AGY_BRAIN") or os.environ.get("SF_AGY_HOME") or not os.environ.get("CLAUDE_CONFIG_DIR"))

def claude_projects_root():
    return os.path.join(os.environ.get("CLAUDE_CONFIG_DIR") or os.path.expanduser("~/.claude"), "projects")

def agy_projects_root():
    agy = os.environ.get("SF_AGY_HOME") or os.path.join(os.environ.get("XDG_STATE_HOME") or os.path.expanduser("~/.local/state"), "superfactory", "antigravity")
    return os.path.join(agy, "projects")

def brain_root():
    if not agy_enabled():
        return None
    if os.environ.get("SF_AGY_BRAIN"):
        b = os.environ["SF_AGY_BRAIN"]
    elif os.environ.get("SF_AGY_HOME"):
        b = os.path.join(os.environ["SF_AGY_HOME"], "brain")
    else:
        b = os.path.join(os.path.expanduser("~"), ".gemini", "antigravity-cli", "brain")
    return b if os.path.isdir(b) else None

def brain_transcript(broot, cid):
    return os.path.join(broot, cid, ".system_generated", "logs", "transcript.jsonl")

def project_roots():
    roots = [(claude_projects_root(), False)]
    if agy_enabled():
        roots.append((agy_projects_root(), True))
    return roots

def projects_for(cwd):
    key = re.sub(r"[^A-Za-z0-9]", "-", cwd)
    return [(os.path.join(r, key), is_agy) for r, is_agy in project_roots()]

MARK = "--sf-transcripts--"
KEEP = ("input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens")
AGY_KEEP = ("inputTokens", "outputTokens", "cachedReadTokens", "cachedWriteTokens") + KEEP
BRAIN_KEEP = ("input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens")
UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.I)
SUB_CALL_RE = re.compile(rb'"(?:id|toolCallId|tool_use_id)"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):call_', re.I)
CREATED_SUB_RE = re.compile(r'Created the following subagent:\s*\{\s*"conversationId"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"', re.I)

def slim(line):
    is_usage = b'"usage"' in line and (b'"assistant"' in line or b'"turn-end"' in line)
    is_brain = b'"created_at"' in line and (b'"input_tokens"' in line or b'"output_tokens"' in line or b'"cache_read_tokens"' in line or b'"cache_write_tokens"' in line)
    if b'"agent-name"' not in line and not is_usage and not is_brain:
        return None
    try:
        d = json.loads(line)
    except Exception:
        return None
    if not isinstance(d, dict):
        return None
    if d.get("type") == "agent-name":
        name = d.get("agentName")
        return json.dumps({"type": "agent-name", "agentName": name}) if isinstance(name, str) else None
    if d.get("type") == "turn-end" and isinstance(d.get("usage"), dict):
        u = d["usage"]
        usage = {k: u[k] for k in AGY_KEEP if isinstance(u.get(k), (int, float)) and not isinstance(u.get(k), bool)}
        if not usage:
            return None
        return json.dumps({"type": "turn-end", "timestamp": d.get("timestamp"), "model": d.get("model"), "usage": usage}, separators=(",", ":"))
    if is_brain and d.get("type") not in ("assistant", "turn-end") and isinstance(d.get("created_at"), str):
        toks = {k: d[k] for k in BRAIN_KEEP if isinstance(d.get(k), (int, float)) and not isinstance(d.get(k), bool)}
        if not toks:
            return None
        out = {"type": d.get("type"), "created_at": d.get("created_at"), **toks}
        if isinstance(d.get("step_index"), int) and not isinstance(d.get("step_index"), bool):
            out["step_index"] = d["step_index"]
        if isinstance(d.get("model"), str):
            out["model"] = d["model"]
        return json.dumps(out, separators=(",", ":"))
    m = d.get("message") if isinstance(d.get("message"), dict) else {}
    u = m.get("usage")
    if d.get("type") != "assistant" or not isinstance(u, dict):
        return None
    usage = {k: u[k] for k in KEEP if isinstance(u.get(k), (int, float)) and not isinstance(u.get(k), bool)}
    cc = u.get("cache_creation")
    if isinstance(cc, dict) and isinstance(cc.get("ephemeral_1h_input_tokens"), (int, float)):
        usage["cache_creation"] = {"ephemeral_1h_input_tokens": cc["ephemeral_1h_input_tokens"]}
    out = {"type": "assistant", "timestamp": d.get("timestamp"), "requestId": d.get("requestId"),
           "uuid": d.get("uuid"), "message": {"id": m.get("id"), "model": m.get("model"), "usage": usage}}
    q = d.get("quotaLimits")
    if isinstance(q, dict) and q.get("rateLimitType") == "seven_day":
        out["quotaLimits"] = {k: q.get(k) for k in ("rateLimitType", "status", "resetsAt")}
    return json.dumps(out, separators=(",", ":"))

def read_incremental(path, off):
    try:
        size = os.stat(path).st_size
    except OSError:
        return None
    reset = size < off
    if reset:
        off = 0
    if size == off:
        return (off, reset, b"")
    try:
        with open(path, "rb") as f:
            f.seek(off)
            data = f.read(size - off)
    except OSError:
        return None
    end = data.rfind(b"\n") + 1
    return (off + end, reset, data[:end])

def extract_links(kind, chunk):
    found = set()
    if not chunk:
        return found
    if kind == "proj":
        if b":call_" in chunk:
            for m in SUB_CALL_RE.finditer(chunk):
                found.add(m.group(1).decode("ascii").lower())
        return found
    if b"Created the following subagent" not in chunk:
        return found
    for raw in chunk.split(b"\n"):
        if b"Created the following subagent" not in raw:
            continue
        try:
            d = json.loads(raw)
        except Exception:
            continue
        c = d.get("content") if isinstance(d, dict) else None
        if isinstance(c, str):
            for m in CREATED_SUB_RE.finditer(c):
                found.add(m.group(1).lower())
    return found

def take(path, off, out, taken, scan_kind=None, known_links=None, link_out=None, link_cache=None):
    if path in taken:
        return
    taken.add(path)
    res = read_incremental(path, off)
    if res is None:
        return
    new_off, reset, chunk = res
    if chunk or reset:
        lines = [s for s in (slim(raw) for raw in chunk.split(b"\n")[:-1]) if s is not None]
        out[path] = {"off": new_off, "reset": reset, "lines": lines}
    if scan_kind and link_cache is not None and path not in link_cache:
        info = known_links.get(path) if known_links else None
        loff = info.get("off", 0) if isinstance(info, dict) else None
        if reset or (loff is None and off == 0) or loff == off:
            base = set() if (reset or loff is None) else set(info.get("ids") or ())
            added = extract_links(scan_kind, chunk)
            ids = base | added
            link_cache[path] = ids
            if reset or new_off != (loff if loff is not None else -1):
                is_reset = reset or loff is None
                link_out[path] = {"off": new_off, "reset": is_reset, "ids": sorted(ids if is_reset else added)}

def fresh(p, since):
    try:
        return os.stat(p).st_mtime * 1000 >= since
    except OSError:
        return False

def agy_project_sids():
    ids = set()
    root = agy_projects_root()
    try:
        dirs = os.listdir(root)
    except OSError:
        return ids
    for d in dirs:
        try:
            for n in os.listdir(os.path.join(root, d)):
                if n.endswith(".jsonl"):
                    ids.add(n[:-len(".jsonl")].lower())
        except OSError:
            pass
    return ids

def scan_links(path, kind, known_links, link_out, link_cache):
    if path in link_cache:
        return link_cache[path]
    info = known_links.get(path)
    off = info.get("off", 0) if isinstance(info, dict) else 0
    prev = set(info.get("ids") or ()) if isinstance(info, dict) else set()
    res = read_incremental(path, off)
    if res is None:
        link_cache[path] = prev
        return prev
    new_off, reset, chunk = res
    base = set() if reset else set(prev)
    added = extract_links(kind, chunk)
    ids = base | added
    link_cache[path] = ids
    if reset or new_off != off or info is None:
        is_reset = reset or info is None
        link_out[path] = {"off": new_off, "reset": is_reset, "ids": sorted(ids if is_reset else added)}
    return ids

def agy_subagent_paths(proj_path, sid, since, offsets, data, taken, broot, proj_sids, known_links, link_out, link_cache):
    root_id = sid.lower()
    seen = set()
    queue = list(scan_links(proj_path, "proj", known_links, link_out, link_cache) |
                 scan_links(brain_transcript(broot, sid), "brain", known_links, link_out, link_cache))
    while queue:
        cid = queue.pop(0).lower()
        if cid == root_id or cid in seen or cid in proj_sids:
            continue
        seen.add(cid)
        bp = brain_transcript(broot, cid)
        if fresh(bp, since):
            take(bp, offsets.get(bp, 0), data, taken, "brain", known_links, link_out, link_cache)
        for nxt in scan_links(bp, "brain", known_links, link_out, link_cache):
            if nxt not in seen:
                queue.append(nxt)
    return [brain_transcript(broot, cid) for cid in sorted(seen)]

def collect(dirs, since, offsets, data, taken, broot, proj_sids, known_links, link_out, link_cache):
    seen = []
    for d, is_agy in dirs:
        try:
            names = sorted(os.listdir(d))
        except OSError:
            continue
        for n in names:
            p = os.path.join(d, n)
            if not n.endswith(".jsonl") or not fresh(p, since):
                continue
            sid = n[:-len(".jsonl")]
            use_agy = bool(is_agy and broot and UUID_RE.match(sid))
            take(p, offsets.get(p, 0), data, taken, "proj" if use_agy else None, known_links, link_out, link_cache)
            sub = os.path.join(d, sid, "subagents")
            try:
                subs = [os.path.join(sub, s) for s in sorted(os.listdir(sub)) if s.endswith(".jsonl")]
            except OSError:
                subs = []
            if use_agy:
                subs.extend(agy_subagent_paths(p, sid, since, offsets, data, taken, broot, proj_sids, known_links, link_out, link_cache))
            fresh_subs = [s for s in dict.fromkeys(subs) if fresh(s, since)]
            for s in fresh_subs:
                take(s, offsets.get(s, 0), data, taken)
            seen.append({"p": p, "subs": fresh_subs})
    return seen

def main(q):
    listing, data, link_out = {}, {}, {}
    taken = set()
    broot = brain_root()
    proj_sids = agy_project_sids() if broot else set()
    known_links = q.get("links") or {}
    link_cache = {}
    for cwd in q["cwds"]:
        dirs = dict.fromkeys(projects_for(cwd) + projects_for(os.path.realpath(cwd)))
        listing[cwd] = collect(dirs, q["since"], q["offsets"], data, taken, broot, proj_sids, known_links, link_out, link_cache)
    if q.get("all") is not None:
        dirs = []
        for root, is_agy in project_roots():
            try:
                dirs.extend((os.path.join(root, n), is_agy) for n in sorted(os.listdir(root)))
            except OSError:
                pass
        all_files = collect(dirs, q["all"], q["offsets"], data, taken, broot, proj_sids, known_links, link_out, link_cache)
        if broot:
            listed = set()
            for f in all_files:
                listed.add(f["p"])
                listed.update(f["subs"])
            try:
                cids = sorted(os.listdir(broot))
            except OSError:
                cids = []
            for cid in cids:
                if cid.lower() in proj_sids:
                    continue
                bp = brain_transcript(broot, cid)
                if bp in listed or not fresh(bp, q["all"]):
                    continue
                listed.add(bp)
                take(bp, q["offsets"].get(bp, 0), data, taken, "brain", known_links, link_out, link_cache)
                all_files.append({"p": bp, "subs": []})
        listing["*"] = all_files
    reply = {"listing": listing, "data": data}
    if link_out:
        reply["links"] = link_out
    sys.stdout.write("\n" + MARK + "\n" + json.dumps(reply, separators=(",", ":")))
`;

// What a login shell prints on its own (a motd, an rc file's echo) comes before the script's
// reply, which starts after the script's marker line.
const MARK = "\n--sf-transcripts--\n";

export function parseReply(out: string): RemoteRead {
  const at = out.lastIndexOf(MARK);
  if (at < 0) throw new Error(`its reply is not the script's: ${JSON.stringify(out.slice(0, 200))}`);
  let r: RemoteRead;
  try {
    r = JSON.parse(out.slice(at + MARK.length)) as RemoteRead;
  } catch (e) {
    throw new Error(`its reply is not JSON (${(e as Error).message}): ${JSON.stringify(out.slice(at + MARK.length, at + MARK.length + 200))}`);
  }
  if (!r || typeof r.listing !== "object" || typeof r.data !== "object") throw new Error("its reply has no listing");
  return r;
}

// The script with its query, which goes in as base64 so no byte of a path can end the literal.
export const probeFor = (q: RemoteQuery): string =>
  `${PROBE}\nmain(json.loads(base64.b64decode("${Buffer.from(JSON.stringify(q)).toString("base64")}")))\n`;

export const READ_TIMEOUT_MS = 180_000;

// ssh in batch mode, so a missing key fails rather than prompts, and compressed, as the first read
// sends tens of megabytes of JSON. `dest` is config.ts's checked destination, never an option. The
// board runs as a service, with no ssh agent, so the key must be one ssh finds itself: an
// IdentityFile in ~/.ssh/config for the destination, or a default identity, with no passphrase.
export function sshRunner(dest: string, timeoutMs = READ_TIMEOUT_MS): Runner {
  return (script) =>
    new Promise((resolve, reject) => {
      if (!dest) return reject(new Error("it has no ssh destination; set hosts.<name>.ssh"));
      const p = spawn("ssh", ["-C", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "--", dest, "python3 -"], { stdio: ["pipe", "pipe", "pipe"] });
      const out: Buffer[] = [];
      let err = "";
      const timer = setTimeout(() => p.kill("SIGKILL"), timeoutMs);
      p.stdout.on("data", (b: Buffer) => out.push(b));
      p.stderr.on("data", (b: Buffer) => (err = (err + b.toString("utf8")).slice(-2000)));
      p.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      p.on("close", (code, signal) => {
        clearTimeout(timer);
        if (code === 0) resolve(Buffer.concat(out).toString("utf8"));
        else {
          const last = err.trim().split("\n").slice(-1)[0] ?? "";
          const hint = /permission denied|publickey/i.test(last) ? " (the board has no ssh agent: give the destination an IdentityFile with no passphrase in ~/.ssh/config)" : "";
          reject(new Error(`ssh ${dest} ${signal ? `was killed (${signal}) after ${timeoutMs / 1000} s` : `exited ${code}`}${last ? `: ${last}` : ""}${hint}`));
        }
      });
      p.stdin.on("error", () => {
        // the close handler says why
      });
      p.stdin.end(script);
    });
}
