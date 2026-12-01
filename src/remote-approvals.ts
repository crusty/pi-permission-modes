/**
 * Remote approvals: one prompt helper for every dialog the extension opens.
 *
 * `promptUser` shows the TUI dialog exactly as before. When the global config
 * turns `remoteApprovals` on and the prompt's surface is listed, it also
 * publishes the prompt on `pi.events` (contract: docs/remote-events.md) and
 * races the local answer against a remote `submit`, e.g. from a paired phone
 * (remote-pi). The first valid answer wins; the other side is dismissed.
 *
 * A remote answer is limited to `allowedChoices`; the TUI keeps the full list.
 * Disabled, no bus, or a surface not listed: no event at all and the same
 * `ctx.ui` call as without this module.
 *
 * SDK-free (types only) so it runs under plain `node --test`.
 */

import { randomUUID } from "node:crypto";
import type { PromptSurface, RemoteApprovalsConfig, RemoteChoice } from "./schema.ts";

export const REMOTE_EVENT_VERSION = 1;
export const EV_STARTED = "pi-permission-modes:approval:started";
export const EV_SUBMIT = "pi-permission-modes:approval:submit";
export const EV_SUBMIT_RESULT = "pi-permission-modes:approval:submit-result";
export const EV_COMPLETED = "pi-permission-modes:approval:completed";

/** `pi.events`, structurally (event-bus.d.ts). */
export interface EventBus {
  on(channel: string, handler: (data: unknown) => void): () => void;
  emit(channel: string, data: unknown): void;
}

/** The slice of `ctx.ui` a prompt needs. */
export interface PromptUI {
  select(title: string, options: string[], opts?: { signal?: AbortSignal }): Promise<string | undefined>;
  confirm(title: string, message: string, opts?: { signal?: AbortSignal }): Promise<boolean>;
  notify(message: string, type?: "info" | "warning" | "error"): void;
}

interface BaseRequest {
  title: string;
  surface: PromptSurface;
  /** Active permission mode name, published for the remote side's display. */
  mode: string;
  /** Dismisses the prompt (both sides) when aborted. */
  signal?: AbortSignal;
}

export interface SelectRequest extends BaseRequest {
  method: "select";
  options: string[];
  /** The remote choice an option stands for, when its label is not one itself (e.g. "Accept: ..." → "Allow once"). */
  choices?: Record<string, RemoteChoice>;
  /** The full subject the one-line title shortens (a bash command), for a remote renderer. The TUI shows it in the tool call. */
  detail?: string;
}

export interface ConfirmRequest extends BaseRequest {
  method: "confirm";
  message: string;
}

export type CompletedBy = "local" | "remote" | "timeout" | "dismissed";

type Submit = { version: number; requestId: string; submitId: string; response: unknown; source?: unknown };

/** A tool call's arguments as readable text: multi-line strings (a script) verbatim on their own lines, the rest inline. */
export function describeArgs(args: Record<string, unknown>): string {
  const lines = Object.entries(args).map(([k, v]) =>
    typeof v === "string" ? (v.includes("\n") ? `${k}:\n${v}` : `${k}: ${v}`) : `${k}: ${JSON.stringify(v)}`,
  );
  return lines.length > 0 ? lines.join("\n") : "(none)";
}

/** The remote choice an option label stands for. */
export function choiceOf(option: string, choices: Record<string, RemoteChoice> | undefined): string {
  return choices?.[option] ?? option;
}

export function promptUser(ui: PromptUI, events: EventBus | undefined, cfg: Required<RemoteApprovalsConfig>, req: SelectRequest): Promise<string | undefined>;
export function promptUser(ui: PromptUI, events: EventBus | undefined, cfg: Required<RemoteApprovalsConfig>, req: ConfirmRequest): Promise<boolean>;
export async function promptUser(
  ui: PromptUI,
  events: EventBus | undefined,
  cfg: Required<RemoteApprovalsConfig>,
  req: SelectRequest | ConfirmRequest,
): Promise<string | boolean | undefined> {
  const local = (signal: AbortSignal | undefined) => {
    const o = signal ? { signal } : undefined;
    return req.method === "select" ? ui.select(req.title, req.options, o) : ui.confirm(req.title, req.message, o);
  };
  if (!cfg.enabled || !events || !cfg.surfaces.includes(req.surface)) return local(req.signal);

  const allowed = new Set<string>(cfg.allowedChoices);
  const remoteOptions = req.method === "select" ? req.options.filter((o) => allowed.has(choiceOf(o, req.choices))) : undefined;
  // Nothing the phone could approve (a network prompt has no "Allow once"): a deny-only sheet is noise, keep it local.
  if (req.method === "select" && !remoteOptions!.some((o) => choiceOf(o, req.choices).startsWith("Allow"))) return local(req.signal);
  // Same for a confirm when "Allow once" (its yes) is not allowed remotely.
  if (req.method === "confirm" && !allowed.has("Allow once")) return local(req.signal);
  const requestId = randomUUID();
  const expiresAt = Date.now() + cfg.timeoutMs;

  const emit = (channel: string, data: Record<string, unknown>) => {
    try {
      events.emit(channel, { version: REMOTE_EVENT_VERSION, requestId, ...data });
    } catch {
      // a listener's failure must never take the prompt down
    }
  };
  let completed = false;
  const complete = (answeredBy: CompletedBy) => {
    if (completed) return;
    completed = true;
    emit(EV_COMPLETED, { answeredBy });
  };

  /** The value a valid remote response resolves the prompt with, or the reason it is refused. */
  const accept = (response: unknown): { value: string | boolean | undefined; label: string } | { error: string } => {
    const r = response as { kind?: unknown; value?: unknown; confirmed?: unknown } | null;
    if (!r || typeof r !== "object") return { error: "malformed response" };
    if (r.kind === "cancel") {
      // A dismissed remote dialog is a refusal (select: dismissed, confirm: no), so it needs "Deny".
      if (!allowed.has("Deny")) return { error: "Deny is not allowed remotely" };
      return { value: req.method === "select" ? undefined : false, label: "Dismissed" };
    }
    if (req.method === "select") {
      if (r.kind !== "select" || typeof r.value !== "string") return { error: "expected a select answer" };
      if (!remoteOptions?.includes(r.value)) return { error: `"${r.value}" is not allowed remotely` };
      return { value: r.value, label: r.value };
    }
    if (r.kind !== "confirm" || typeof r.confirmed !== "boolean") return { error: "expected a confirm answer" };
    const choice: RemoteChoice = r.confirmed ? "Allow once" : "Deny";
    if (!allowed.has(choice)) return { error: `${r.confirmed ? "Yes" : "No"} is not allowed remotely` };
    return { value: r.confirmed, label: r.confirmed ? "Yes" : "No" };
  };

  const dialog = new AbortController();
  const onAbort = () => dialog.abort();
  req.signal?.addEventListener("abort", onAbort, { once: true });
  if (req.signal?.aborted) dialog.abort();

  let resolveRemote!: (v: { value: string | boolean | undefined; label: string; source: string }) => void;
  const remote = new Promise<{ value: string | boolean | undefined; label: string; source: string }>((r) => (resolveRemote = r));
  let settled = false;

  const unsubscribe = events.on(EV_SUBMIT, (raw) => {
    const s = raw as Submit | null;
    // Unknown versions and other prompts' answers are not ours to judge: ignore them.
    if (!s || typeof s !== "object" || s.version !== REMOTE_EVENT_VERSION || s.requestId !== requestId) return;
    const submitId = typeof s.submitId === "string" ? s.submitId : "";
    const refuse = (error: string) => emit(EV_SUBMIT_RESULT, { submitId, ok: false, error });
    if (settled) return refuse("already answered");
    if (Date.now() > expiresAt) return refuse("expired");
    const a = accept(s.response);
    if ("error" in a) return refuse(a.error);
    settled = true;
    emit(EV_SUBMIT_RESULT, { submitId, ok: true });
    const source = typeof s.source === "string" && s.source.length > 0 ? s.source.slice(0, 80) : "remote";
    resolveRemote({ ...a, source });
  });

  // After the timeout a remote answer is refused; the phone modal is closed, the TUI keeps waiting.
  const timer = setTimeout(() => complete("timeout"), cfg.timeoutMs);
  timer.unref?.();

  try {
    emit(EV_STARTED, {
      method: req.method,
      title: req.title,
      ...(req.method === "select" ? { options: remoteOptions, ...(req.detail ? { detail: req.detail } : {}) } : { message: req.message }),
      surface: req.surface,
      mode: req.mode,
      expiresAt,
    });
    const localAnswer = local(dialog.signal).then((value) => {
      settled = true; // a remote submit arriving now is too late
      return { by: "local" as const, value };
    });
    const winner = await Promise.race([localAnswer, remote.then((r) => ({ by: "remote" as const, ...r }))]);
    if (winner.by === "remote") {
      dialog.abort(); // close the TUI dialog
      complete("remote");
      ui.notify(`permission-mode: ${winner.label} from ${winner.source} - ${req.title}`, "info");
      return winner.value;
    }
    const dismissed = req.signal?.aborted || (req.method === "select" && winner.value === undefined);
    complete(dismissed ? "dismissed" : "local");
    return winner.value;
  } finally {
    clearTimeout(timer);
    unsubscribe();
    req.signal?.removeEventListener("abort", onAbort);
  }
}
