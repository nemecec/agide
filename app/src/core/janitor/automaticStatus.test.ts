import { expect, it } from 'vitest';
import { automaticStatusSchema, automaticStatusOf } from './automaticStatus';
import { payloadSchemas, previewSchemas } from '../proposals/schemas';
it('shares cleanup validation and rejects forged origins and unknown fields', () => {
 const payload = { ruleId: 'r', subject: 'agent-tab' as const, folderId: null, afterDays: 1, matches: [{ nodeId: 'n', removes: ['n'], since: 's', liveViewNodeIds: ['n'], startupBacklog: true as const }] };
 const preview = { line: 'Clean', facts: [], quotes: [], matches: [{ nodeId: 'n', line: 'Close', facts: [], quotes: [] }] };
 const status = { kind: 'janitor-run' as const, version: 1 as const, runId: 'janrun_00000000-0000-0000-0000-000000000001', payload, preview, result: { outcomes: [] }, interrupted: true };
 expect(payloadSchemas.cleanup.parse(payload), 'same payload shapes').toEqual(automaticStatusSchema.parse(status).payload);
 expect(previewSchemas.cleanup.parse(preview), 'same preview shapes').toEqual(automaticStatusSchema.parse(status).preview);
 const item = { kind: 'status' as const, source: 'app' as const, textAuthor: 'app' as const, origin: 'janitor:agent-tab', payload: status };
 expect(automaticStatusOf(item), 'app evidence accepted').toBeDefined();
 expect(automaticStatusOf({ ...item, origin: 'janitor:ended-session' }), 'wrong subject inert').toBeUndefined();
 expect(automaticStatusSchema.safeParse({ ...status, proposalId: 'forged' }).success, 'proposal payload cannot masquerade').toBe(false);
 expect(payloadSchemas.cleanup.safeParse({ ...payload, matches: [{ ...payload.matches[0], liveViewNodeIds: ['outside'] }] }).success, 'captured views belong to removals').toBe(false);
});
