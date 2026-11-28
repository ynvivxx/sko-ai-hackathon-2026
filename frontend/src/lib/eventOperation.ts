export interface EventOperation {
  key: string;
  fingerprint: string;
}

// The form submits flat payloads. A changed value identifies a new operation;
// a retry of the same payload retains its key until success is acknowledged.
export function eventOperation(previous: EventOperation | null, payload: Record<string, unknown>, newKey = () => crypto.randomUUID()): EventOperation {
  const fingerprint = JSON.stringify(payload, Object.keys(payload).sort());
  return previous?.fingerprint === fingerprint ? previous : { key: newKey(), fingerprint };
}

type OperationStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
const storageKey = (userId: string, fingerprint: string) => `bovid:event-operation:${userId}:${fingerprint}`;

export function pendingEventOperation(storage: OperationStorage, userId: string, previous: EventOperation | null, payload: Record<string, unknown>, newKey = () => crypto.randomUUID()): EventOperation {
  const fingerprint = JSON.stringify(payload, Object.keys(payload).sort());
  const saved = storage.getItem(storageKey(userId, fingerprint));
  const operation = saved ? {key: saved, fingerprint} : eventOperation(previous, payload, newKey);
  // Save before sending: a reload after a lost response must not lose the key.
  storage.setItem(storageKey(userId, fingerprint), operation.key);
  return operation;
}

export function acknowledgeEventOperation(storage: OperationStorage, userId: string, operation: EventOperation | null) {
  if (operation) storage.removeItem(storageKey(userId, operation.fingerprint));
}
