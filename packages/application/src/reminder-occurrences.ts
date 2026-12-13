import {
  type ReminderOccurrenceActions,
  type ReminderOccurrenceChoice,
  type ReminderOccurrenceTarget,
  reminderOccurrenceOperation,
} from '@assistant/persistence';

export function reminderOccurrences(repository: ReminderOccurrenceActions, ownerId: string) {
  const owns = (target: ReminderOccurrenceTarget) => target.agentId === ownerId;
  return {
    state(target: ReminderOccurrenceTarget) {
      return owns(target)
        ? (repository.state?.(target) ?? Promise.resolve(null))
        : Promise.resolve(null);
    },
    read(target: ReminderOccurrenceTarget, operationId: string) {
      if (
        !owns(target) ||
        !(['snooze', 'done'] as const).some(
          (decision) => reminderOccurrenceOperation(target, decision) === operationId,
        )
      )
        return Promise.resolve(null);
      return repository.read(target, operationId);
    },
    decide(target: ReminderOccurrenceTarget, choice: ReminderOccurrenceChoice) {
      if (
        !owns(target) ||
        reminderOccurrenceOperation(target, choice.decision) !== choice.operationId
      )
        return Promise.resolve(null);
      return repository.decide(target, choice);
    },
  };
}
