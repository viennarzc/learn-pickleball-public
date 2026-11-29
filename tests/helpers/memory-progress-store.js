import { createFreshProgress } from "../../content/progress.js";
import { applyProgressAction } from "../../content/progress-service.js";

const copy = (value) => JSON.parse(JSON.stringify(value));

// A small repository double for tests of rendering and focus. Storage behavior
// is covered separately by repository tests and real-browser IndexedDB tests.
export function createMemoryProgressStore({ key, storage }) {
  let initial = createFreshProgress();
  try {
    const raw = storage?.getItem(key);
    if (raw) initial = JSON.parse(raw);
  } catch { /* Tests can also exercise session-only rendering. */ }
  let record = { format: 1, id: "test-record", generation: 0, revision: 0,
    placement: { token: "test-placement", revision: 0 }, progress: initial,
    sources: { plain: null, coordinated: null }, recovery: [] };
  let current = { status: "ready", record, progress: record.progress, generation: 0 };

  function seed(progress) {
    record = { ...record, revision: record.revision + 1, progress };
    current = { status: "ready", record, progress: record.progress, generation: record.generation };
    return current;
  }
  async function update(expected, action, { reset = false } = {}) {
    if (expected?.id !== record.id || expected.generation !== record.generation) return { ...current, status: "reset-conflict" };
    record = copy(record);
    let value = null;
    if (reset) {
      record.progress = createFreshProgress();
      record.generation += 1;
      record.recovery = [];
      record.placement = { token: "reset-placement", revision: 0 };
    } else {
      value = applyProgressAction(record.progress, action);
      if (["set-entry", "placement-restart", "diagnostic-answer"].includes(action.type)) {
        record.placement.revision += 1;
        if (action.type !== "diagnostic-answer") record.placement.token = action.token;
      }
    }
    record.revision += 1;
    current = { status: "ready", record, progress: record.progress, generation: record.generation };
    return { ...current, value, committed: true };
  }
  return { recordKey: `${key}:coordinated`, read: () => current, load: async () => current, update,
    subscribe: () => () => {}, seed };
}
