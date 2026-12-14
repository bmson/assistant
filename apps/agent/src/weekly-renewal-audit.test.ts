import type { InstallationStore } from '@assistant/firestore';
import type { Records } from '@assistant/persistence';
import { describe, expect, it, vi } from 'vitest';
import { startRenewalAudit } from './weekly-renewal-audit.js';

describe('weekly renewal audit publication scope', () => {
  const task = { agentId: 'owner' } as Records['tasks'];

  it.each(['2027-01-03', '2027-01-04', 'invalid'])(
    'does not open an audit transaction for an out-of-scope publication on %s',
    async (day) => {
      const runTransaction = vi.fn();
      const store = { db: { runTransaction } } as unknown as InstallationStore;
      await expect(startRenewalAudit(store, task, 'lead', 'grant', day)).resolves.toBeNull();
      expect(runTransaction).not.toHaveBeenCalled();
    },
  );

  it.each(['2027-01-05', '2027-01-09'])(
    'uses the normal audit transaction for a publication on %s',
    async (day) => {
      const runTransaction = vi.fn().mockResolvedValue(null);
      const store = { db: { runTransaction } } as unknown as InstallationStore;
      await expect(startRenewalAudit(store, task, 'lead', 'grant', day)).resolves.toBeNull();
      expect(runTransaction).toHaveBeenCalledTimes(1);
    },
  );
});
