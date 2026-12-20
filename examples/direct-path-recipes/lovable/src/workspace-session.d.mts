// Types for workspace-session.mjs, so a TypeScript app (Lovable's default) can
// import it under `strict`. Keep it beside the .mjs file.

export type WorkspaceSessionState = "starting" | "signed_in" | "renewing" | "ended" | "not_framed";

export interface WorkspaceSessionOptions {
  /** Exactly the Workspace origin, e.g. "https://workspace.xray.tech". */
  workspaceOrigin: string;
  window?: Window;
  fetchImpl?: typeof fetch;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (id: unknown) => void;
  renewLeadMs?: number;
  handshakeTimeoutMs?: number;
  maxAttempts?: number;
  onChange?: (state: WorkspaceSessionState) => void;
}

export interface WorkspaceSession {
  start(): void;
  stop(): void;
  readonly state: WorkspaceSessionState;
  /** Whether a token is held. Never the token itself. */
  readonly signedIn: boolean;
  /** Calls this app's own server, same origin paths only, with the member's token. */
  api(path: string, init?: RequestInit): Promise<Response>;
}

export const RENEW_LEAD_MS: number;
export const HANDSHAKE_TIMEOUT_MS: number;
export const MAX_ATTEMPTS: number;

export function createWorkspaceSession(options: WorkspaceSessionOptions): WorkspaceSession;
