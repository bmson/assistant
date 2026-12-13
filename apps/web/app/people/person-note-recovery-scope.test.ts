import { describe, expect, it } from 'vitest';
import { personNoteRecoveryPartition } from './person-note-recovery-scope';

const base = {
  authSecret: 'test-secret-only',
  ownerEmail: 'owner@example.test',
  ownerId: '11111111-1111-4111-8111-111111111111',
  formSessionScope: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  workspaceId: 'test-workspace',
  firestoreProject: 'project-a',
  firestoreDatabaseId: 'database-a',
};

describe('person-note recovery partition', () => {
  it('stays stable when current issuance disappears and does not expose identity/config values', () => {
    const withGrant = personNoteRecoveryPartition(base);
    const withoutGrant = personNoteRecoveryPartition(base);
    expect(withGrant).toBeTruthy();
    expect(withoutGrant).toBe(withGrant);
    expect(withGrant).toMatch(/^[a-f0-9]{64}$/);
    expect(withGrant).not.toContain(base.ownerEmail);
    expect(withGrant).not.toContain(base.firestoreProject);
    expect(withGrant).not.toContain(base.firestoreDatabaseId);
  });

  it.each([
    { ownerEmail: 'other@example.test' },
    { ownerId: '22222222-2222-4222-8222-222222222222' },
    { formSessionScope: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' },
    { workspaceId: 'other-workspace' },
    { firestoreProject: 'project-b' },
    { firestoreDatabaseId: 'database-b' },
  ])('isolates a changed owner/server/session scope (%s)', (change) => {
    expect(personNoteRecoveryPartition({ ...base, ...change })).not.toBe(
      personNoteRecoveryPartition(base),
    );
  });

  it('fails closed if the current authenticated owner/server/session scope is unverified', () => {
    expect(personNoteRecoveryPartition({ ...base, ownerId: null })).toBeNull();
    expect(personNoteRecoveryPartition({ ...base, formSessionScope: null })).toBeNull();
    expect(personNoteRecoveryPartition({ ...base, firestoreProject: '' })).toBeNull();
    expect(personNoteRecoveryPartition({ ...base, authSecret: undefined })).toBeNull();
  });

  it('keeps the existing Firestore partition across this retirement', () => {
    expect(personNoteRecoveryPartition(base)).toBe(
      '593c0ec83e7851bd13ff1965efc04b767884177a3a105384741022322ed6a228',
    );
  });
});
