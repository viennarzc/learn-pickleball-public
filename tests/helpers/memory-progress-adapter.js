const clone = (value) => value === undefined ? undefined : JSON.parse(JSON.stringify(value));

// Models serialized transactions for repository contract tests. Browser tests
// exercise the actual IndexedDB transaction and lifecycle implementation.
export function memoryProgressAdapter() {
  const records = new Map();
  let tail = Promise.resolve();
  let failure = null;
  return {
    async read(key) { await tail; return clone(records.get(key)); },
    transact(key, operation) {
      const next = tail.then(() => {
        if (failure) { const error = failure; failure = null; throw error; }
        const decision = operation(clone(records.get(key)));
        if (Object.hasOwn(decision, "record")) records.set(key, clone(decision.record));
        return clone(decision.result);
      });
      tail = next.catch(() => {});
      return next;
    },
    set(key, value) { records.set(key, clone(value)); },
    get(key) { return clone(records.get(key)); },
    failNext(error = Object.assign(new Error("aborted"), { confirmedAbort: true })) { failure = error; },
  };
}
