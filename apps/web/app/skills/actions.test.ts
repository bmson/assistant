import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  owner: vi.fn(),
  revalidate: vi.fn(),
  mobileSkill: {
    write: vi.fn(),
    delete: vi.fn(),
    deprecate: vi.fn(),
  },
}));
vi.mock('@/auth', () => ({ requireOwner: mocks.owner }));
vi.mock('@/lib/mobile-skill-write', () => ({
  writeFirestoreMobileSkill: mocks.mobileSkill.write,
  deleteFirestoreMobileSkill: mocks.mobileSkill.delete,
  setFirestoreMobileSkillDeprecated: mocks.mobileSkill.deprecate,
}));
vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidate }));

import {
  addSkillAction,
  deleteSkillAction,
  editSkillAction,
  toggleSkillDeprecatedAction,
} from './actions';

const id = '11111111-2222-4333-8444-555555555555';
const input = { name: 'Planning', preconditions: '', steps: 'Check the goal', gotchas: '' };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.owner.mockResolvedValue(undefined);
  mocks.mobileSkill.write.mockResolvedValue(undefined);
  mocks.mobileSkill.delete.mockResolvedValue(undefined);
  mocks.mobileSkill.deprecate.mockResolvedValue(undefined);
});

describe('owner Skills actions', () => {
  it('authenticates, writes every mutation through the Firestore skill path, and revalidates', async () => {
    await expect(addSkillAction(input)).resolves.toEqual({});
    expect(mocks.owner).toHaveBeenCalledOnce();
    await expect(editSkillAction(id, input)).resolves.toEqual({});
    await deleteSkillAction(id);
    await toggleSkillDeprecatedAction(id, true);

    expect(mocks.mobileSkill.write).toHaveBeenNthCalledWith(1, input);
    expect(mocks.mobileSkill.write).toHaveBeenNthCalledWith(2, input, id);
    expect(mocks.mobileSkill.delete).toHaveBeenCalledWith(id);
    expect(mocks.mobileSkill.deprecate).toHaveBeenCalledWith(id, true);
    expect(mocks.revalidate).toHaveBeenCalledTimes(4);
    expect(mocks.revalidate).toHaveBeenCalledWith('/skills');
  });

  it('returns a refused write as an error without revalidating', async () => {
    mocks.mobileSkill.write.mockRejectedValueOnce(new Error('Skill name is required.'));
    await expect(addSkillAction(input)).resolves.toEqual({ error: 'Skill name is required.' });
    expect(mocks.revalidate).not.toHaveBeenCalled();
  });

  it('writes nothing when authentication or the skill id is invalid', async () => {
    mocks.owner.mockRejectedValueOnce(new Error('Unauthorized'));
    await expect(addSkillAction(input)).rejects.toThrow('Unauthorized');

    await expect(editSkillAction('bad-id', input)).resolves.toEqual({ error: 'Invalid skill.' });
    await deleteSkillAction('bad-id');
    await toggleSkillDeprecatedAction('bad-id', true);
    expect(mocks.mobileSkill.write).not.toHaveBeenCalled();
    expect(mocks.mobileSkill.delete).not.toHaveBeenCalled();
    expect(mocks.mobileSkill.deprecate).not.toHaveBeenCalled();
    expect(mocks.revalidate).not.toHaveBeenCalled();
  });
});
