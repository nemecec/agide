import { z } from 'zod';

export const sessionRefsSettingsSchema = z.strictObject({
  jiraProjectKeys: z.array(z.string().trim().toUpperCase().regex(/^[A-Z][A-Z0-9_]{1,9}$/)).max(100).describe('Jira project keys').optional(),
});

export type SessionRefsSettingsInput = z.infer<typeof sessionRefsSettingsSchema>;
