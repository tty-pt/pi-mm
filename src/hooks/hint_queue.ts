/**
 * Bounded per-session hint queue drained into `before_agent_start` system prompt sections.
 * Replaces `pi.sendMessage(..., { deliverAs: "nextTurn" })` from tool_result hooks so
 * automated dossiers, epistemic drift alerts, and guardrails never land after the user's
 * next message or clobber ACP prompt framing.
 */

const pendingSessionHints = new Map<string, string[]>();

const DEFAULT_MAX_HINTS = 4;
const DEFAULT_MAX_CHARS = 2400;

export function enqueueSessionHint(
  sessionId: string,
  hint: string,
  maxItems = DEFAULT_MAX_HINTS,
  maxChars = DEFAULT_MAX_CHARS,
): boolean {
  const clean = hint.trim();
  if (!sessionId || !clean) return false;
  let queue = pendingSessionHints.get(sessionId);
  if (!queue) {
    queue = [];
    pendingSessionHints.set(sessionId, queue);
  }
  if (queue.includes(clean)) return false;
  if (queue.length >= maxItems) return false;

  const usedChars = queue.reduce((sum, item) => sum + item.length + 2, 0);
  const remaining = maxChars - usedChars;
  if (remaining < 80) return false;

  const bounded = clean.length > remaining
    ? `${clean.slice(0, remaining - 3).trimEnd()}...`
    : clean;
  queue.push(bounded);
  return true;
}

export function drainSessionHints(sessionId: string): string {
  if (!sessionId) return "";
  const queue = pendingSessionHints.get(sessionId);
  if (!queue || queue.length === 0) return "";
  pendingSessionHints.delete(sessionId);
  return queue.join("\n\n");
}

export function clearSessionHints(sessionId?: string): void {
  if (sessionId) {
    pendingSessionHints.delete(sessionId);
  } else {
    pendingSessionHints.clear();
  }
}
