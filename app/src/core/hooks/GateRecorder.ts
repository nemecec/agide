import { runGate } from '../permissions/gateRun';
import type { GateFile } from '../permissions/types';
import type { SessionId } from '../session/types';
import type { GateRecorder } from './types';

/** The gate of a launch as the permissions contributor writes it (`LaunchPolicy.gate`); `inboxDir` is absent under `http`. */
export type SessionGate = Omit<GateFile, 'inboxDir'> & { readonly inboxDir?: string };

/**
 * The inspector's record under the `http` transport (0043 section 4.1). The app keeps the gate of each launch in
 * memory, from the content it writes into the session's `gate.json`, and runs the same inspector over the
 * `PreToolUse` payload it received, so no record travels through a directory the agent can write and a field
 * `agide_gate` in the payload is replaced by the app's own.
 */
export class SessionGateRecorder implements GateRecorder {
  private readonly gates = new Map<SessionId, SessionGate>();

  /** Keeps the gate of a session's launch; a later launch replaces it. Content that is not a gate of the session is ignored. */
  set(sessionId: SessionId, gate: unknown): void {
    if (isGate(gate) && gate.sessionId === sessionId) this.gates.set(sessionId, gate);
    else this.gates.delete(sessionId);
  }

  forget(sessionId: SessionId): void {
    this.gates.delete(sessionId);
  }

  record(sessionId: SessionId, payload: Readonly<Record<string, unknown>>): Record<string, unknown> | undefined {
    if (payload['hook_event_name'] !== 'PreToolUse') return undefined;
    const gate = this.gates.get(sessionId);
    if (gate === undefined) return undefined;
    return runGate(JSON.stringify(payload), { ...gate, inboxDir: '' })?.record;
  }
}

function isGate(value: unknown): value is SessionGate {
  if (typeof value !== 'object' || value === null) return false;
  const gate = value as Record<string, unknown>;
  return gate['schema'] === 1 && typeof gate['sessionId'] === 'string' && Array.isArray(gate['table']) && typeof gate['outward'] === 'object' && Array.isArray(gate['allowedHosts']);
}
