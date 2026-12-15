// Which CLI runs an agent's sessions; a Transport says where.
import type { RoleName } from "../config.js";
import type { PlanFetch } from "../board/plan-usage.js";
import type { Session } from "../fleet.js";
import type { SessionSettings } from "../settings.js";
import type { StartRequest } from "../transport.js";
import type { BackendCapabilities } from "./capabilities.js";
import type { Workspace } from "../workspace.js";

// What a background start needs, in no CLI's terms; the backend turns it into its own arguments.
export interface LaunchSpec {
  name: string;
  role: RoleName;
  prompt: string;
  appendixPath: string | null;
  // The file installSettings wrote, or null for a backend that takes no settings file.
  settings: string | null;
  addDirs: string[];
  workspace?: string;
  host?: string;
  remoteControl?: string;
  mcpConfig?: string;
  model?: string;
  effort?: string;
  autocompact?: string;
  permissionMode?: string;
}

// A live model/effort update on a running session.
export interface ModelUpdate {
  model?: string;
  effort?: string;
}

export interface ModelUpdateResult {
  applied: boolean;
  queued: boolean;
  model: string | null;
  effort: string | null;
  pendingModel?: string;
  pendingEffort?: string;
}

export interface AgentBackend extends BackendCapabilities {
  readonly name: string;

  launchArgs(spec: LaunchSpec): string[];
  // The session's id, or "?", once something that outlives the caller holds the session.
  start(req: StartRequest, appendixPath: string | null): string;
  stop(id: string, remove: boolean): void;
  // Why a start did not come up, as whole sentences for the error that says so: the CLI's own reason
  // when the session was on this machine (`here`) and left one, else where to look.
  whyNot(id: string, here: boolean): string;
  // What a live session on this machine says when it only waits for a login, or null. It is listed as
  // alive, and does nothing until someone logs in.
  loginNeeded?(id: string): string | null;

  // sessions() throws ListingTimedOut on a hang; sessionsAsync() resolves to [] on any failure.
  sessions(includeDone?: boolean): Session[];
  sessionsAsync(): Promise<Session[]>;
  alive(s: Session | null | undefined): s is Session;
  // Busy: a session in a turn, which a stop cuts short. Any other live session is idle.
  midTurn(s: Session): boolean;

  // deliver puts a message in a live session as its next prompt, where messageTool cannot reach it.
  readonly messageTool: string | null;
  deliver?(s: Session, text: string, from?: string): void;
  // setModel updates model and/or effort on a live session without stopping it (antigravity).
  setModel?(s: Session, update: ModelUpdate): ModelUpdateResult;

  installSettings?(ws: Workspace, s: SessionSettings): string;

  transcriptsDir(): string;
  projectDir(cwd: string): string;
  transcriptAt(s: Session): number | undefined;

  // The plan's weekly usage, read with the CLI's own login.
  planUsage(): PlanFetch;
}
