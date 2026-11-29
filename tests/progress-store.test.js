import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createProgressStore, coordinatedKey } from "../content/progress-store.js";
import { createFreshProgress, recordPage } from "../content/progress.js";
import { getAllLessons } from "../content/curriculum.js";
import { memoryProgressAdapter } from "./helpers/memory-progress-adapter.js";

const key = "learn-pickleball:v2";
const lessonIds = new Set(getAllLessons().map((lesson) => lesson.id));
const page = (pageId) => ({ type: "page-complete", lessonId: "court-orientation", pageId });
const expected = (snapshot) => ({ id: snapshot.record.id, generation: snapshot.record.generation, placement: { ...snapshot.record.placement } });
function setup() {
  const values = new Map();
  const storage = { getItem: (name) => values.get(name) ?? null, setItem: (name, value) => values.set(name, value), removeItem: (name) => values.delete(name) };
  const adapter = memoryProgressAdapter();
  const create = (namespace = key) => createProgressStore({ key: namespace, lessonIds, storage, adapter });
  return { a: create(), b: create(), create, storage, adapter };
}

describe("IndexedDB progress repository", () => {
  it("initializes once and serializes concurrent page, attempt, and practice actions", async () => {
    const { a, b } = setup();
    const [first, second] = await Promise.all([a.load(), b.load()]);
    assert.equal(first.record.id, second.record.id);
    await Promise.all([a.update(expected(first), page("why-court")), b.update(expected(second), page("name-lines"))]);
    await Promise.all([a.update(expected(first), { type: "page-answer", lessonId: "court-orientation", pageId: "court-recall", activityId: "check", correct: false }),
      b.update(expected(second), { type: "page-answer", lessonId: "court-orientation", pageId: "court-recall", activityId: "check", correct: true })]);
    await Promise.all([a.update(expected(first), { type: "practice-log", lessonId: "court-orientation", mode: "practice", at: "one" }),
      b.update(expected(second), { type: "practice-log", lessonId: "court-orientation", mode: "practice", at: "two" })]);
    const result = await a.load();
    assert.deepEqual(result.progress.lessonProgress["court-orientation"].requiredPages.sort(), ["court-recall", "name-lines", "why-court"]);
    assert.deepEqual(result.progress.lessonProgress["court-orientation"].attempts.check, { count: 2, correct: true });
    assert.deepEqual(result.progress.practiceLogs.map((entry) => entry.at), ["one", "two"]);
    assert.deepEqual(result.progress.lessonProgress["court-orientation"].practiceLogs, result.progress.practiceLogs);
  });

  it("rejects actions after reset and after record recreation", async () => {
    const { a, b, adapter } = setup();
    const original = await a.load();
    await b.load();
    const reset = await b.update(expected(original), null, { reset: true });
    assert.equal(reset.generation, 1);
    assert.equal((await a.update(expected(original), page("why-court"))).status, "reset-conflict");
    const replacement = adapter.get(key);
    replacement.id = "replacement";
    replacement.generation = original.generation;
    replacement.revision = original.record.revision;
    adapter.set(key, replacement);
    assert.equal((await a.update(expected(original), page("why-court"))).status, "reset-conflict");
    assert.deepEqual((await b.load()).progress.lessonProgress, {});
  });

  it("does not report an action as saved when its record disappears", async () => {
    const { a, adapter } = setup();
    const original = await a.load();
    adapter.set(key, undefined);
    const result = await a.update(expected(original), page("why-court"));
    assert.equal(result.committed, false);
    assert.equal(result.status, "reset-conflict");
    assert.deepEqual(result.progress.lessonProgress, {});
  });

  it("discards a delayed read after a newer record replaces it", async () => {
    const { storage, adapter } = setup();
    let release;
    let hold = false;
    let started;
    const reading = new Promise((resolve) => { started = resolve; });
    const wrapped = {
      async read(namespace) {
        const result = await adapter.read(namespace);
        if (hold) { hold = false; await new Promise((resolve) => { release = resolve; started(); }); }
        return result;
      },
      transact: (namespace, operation) => adapter.transact(namespace, operation),
    };
    const store = createProgressStore({ key, lessonIds, storage, adapter: wrapped });
    const initial = await store.load();
    hold = true;
    const delayed = store.load();
    await reading;
    adapter.set(key, { ...initial.record, id: "replacement" });
    const latest = await store.load();
    release();
    assert.equal(latest.record.id, "replacement");
    assert.equal((await delayed).record.id, "replacement");
    assert.equal(store.read().record.id, "replacement");
  });

  it("keeps a committed write ahead of an older delayed refresh", async () => {
    const { storage, adapter } = setup();
    let release;
    let hold = false;
    let started;
    const reading = new Promise((resolve) => { started = resolve; });
    const wrapped = {
      async read(namespace) {
        const result = await adapter.read(namespace);
        if (hold) { hold = false; await new Promise((resolve) => { release = resolve; started(); }); }
        return result;
      },
      transact: (namespace, operation) => adapter.transact(namespace, operation),
    };
    const store = createProgressStore({ key, lessonIds, storage, adapter: wrapped });
    const initial = await store.load();
    hold = true;
    const delayed = store.load();
    await reading;
    await store.update(expected(initial), page("why-court"));
    release();
    assert.deepEqual((await delayed).progress.lessonProgress["court-orientation"].requiredPages, ["why-court"]);
  });

  it("protects new diagnostic answers from stale placement clearing", async () => {
    const { a, b } = setup();
    const start = await a.load();
    await b.load();
    const selected = await a.update(expected(start), { type: "set-entry", entry: "consistency", token: "workflow" });
    const shown = expected(selected);
    await b.load();
    await b.update(shown, { type: "diagnostic-answer", question: "serve", value: 2 });
    assert.equal((await a.update(shown, { type: "placement-restart", token: "new" })).status, "placement-conflict");
    assert.equal((await a.load()).progress.diagnosticAnswers.serve, 2);
    const restarted = await b.update(expected(await b.load()), { type: "placement-restart", token: "new" });
    assert.equal((await a.update(shown, { type: "diagnostic-answer", question: "rally", value: 1 })).status, "placement-conflict");
    assert.deepEqual(restarted.progress.diagnosticAnswers, {});
  });

  it("combines diagnostic answers in one workflow and uses the last committed answer", async () => {
    const { a, b } = setup();
    const start = await a.load();
    await b.load();
    const selected = await a.update(expected(start), { type: "set-entry", entry: "consistency", token: "workflow" });
    const shown = expected(selected);
    await Promise.all([
      a.update(shown, { type: "diagnostic-answer", question: "serve", value: 0 }),
      b.update(shown, { type: "diagnostic-answer", question: "rally", value: 2 }),
    ]);
    for (const question of ["score", "control", "pressure"]) {
      await a.update(shown, { type: "diagnostic-answer", question, value: 2 });
    }
    await b.update(shown, { type: "diagnostic-answer", question: "serve", value: 2 });
    const result = await a.load();
    assert.deepEqual(result.progress.diagnosticAnswers, { serve: 2, rally: 2, score: 2, control: 2, pressure: 2 });
    assert.equal(result.progress.placementAnswers.recommendedUnit, 6);
  });

  it("requires explicit import and preserves source keys and unknown fields", async () => {
    const { a, storage } = setup();
    const old = createFreshProgress();
    old.extension = { keep: true };
    recordPage(old, "court-orientation", "why-court");
    old.lessonProgress["court-orientation"].extra = "keep";
    old.lessonProgress["future-lesson"] = { custom: "keep" };
    const raw = JSON.stringify(old);
    storage.setItem(key, raw);
    const choice = await a.load();
    assert.equal(choice.status, "import-choice");
    const imported = await a.initialize("plain", choice);
    await a.update(expected(imported), page("name-lines"));
    const saved = await a.load();
    assert.deepEqual(saved.progress.extension, { keep: true });
    assert.equal(saved.progress.lessonProgress["court-orientation"].extra, "keep");
    assert.deepEqual(saved.progress.lessonProgress["future-lesson"], { custom: "keep" });
    assert.equal(storage.getItem(key), raw);
  });

  it("imports matching coordinated records including generation and recovery", async () => {
    const { a, storage } = setup();
    const old = createFreshProgress();
    const raw = JSON.stringify(old);
    storage.setItem(key, raw);
    storage.setItem(coordinatedKey(key), JSON.stringify({ schema: 1, generation: 3, progress: old, legacyRaw: raw, recovery: [{ note: "copy" }] }));
    const choice = await a.load();
    assert.equal(choice.candidates.recommended, "coordinated");
    const imported = await a.initialize("coordinated", choice);
    assert.equal(imported.generation, 3);
    assert.deepEqual(imported.record.recovery, [{ note: "copy" }]);
  });

  it("pauses when either old key changes and retains both copies on an explicit choice", async () => {
    const { a, b, storage } = setup();
    const initial = await a.load();
    await a.update(expected(initial), page("why-court"));
    const old = createFreshProgress();
    recordPage(old, "court-orientation", "name-lines");
    storage.setItem(key, JSON.stringify(old));
    const conflict = await b.load();
    assert.equal(conflict.status, "legacy-changed");
    assert.equal((await b.update(expected(conflict), page("service-courts"))).status, "legacy-changed");
    const resolved = await b.resolveLegacy("plain", { ...expected(conflict), revision: conflict.record.revision, sources: conflict.sources });
    assert.equal(resolved.committed, true);
    assert.deepEqual(resolved.progress.lessonProgress["court-orientation"].requiredPages, ["name-lines"]);
    assert.deepEqual(resolved.record.recovery[0].progress.lessonProgress["court-orientation"].requiredPages, ["why-court"]);
    assert.equal((await a.update(expected(initial), page("why-court"))).status, "reset-conflict");
  });

  it("rejects stale recovery choices and preserves invalid data", async () => {
    const { a, storage, adapter } = setup();
    storage.setItem(key, "{broken");
    const choice = await a.load();
    assert.equal(choice.status, "import-choice");
    assert.equal(choice.candidates.plain, null);
    assert.equal((await a.initialize("plain", choice)).status, "invalid-choice");
    storage.setItem(key, JSON.stringify(createFreshProgress()));
    assert.equal((await a.initialize("fresh", choice)).status, "import-choice");
    assert.equal(adapter.get(key), undefined);
    assert.equal(storage.getItem(key), JSON.stringify(createFreshProgress()));
  });

  it("clears recovery copies only on a current explicit request and keeps a conflict open", async () => {
    const { a, storage } = setup();
    await a.load();
    storage.setItem(key, JSON.stringify(createFreshProgress()));
    const first = await a.load();
    await a.resolveLegacy("current", { ...expected(first), revision: first.record.revision, sources: first.sources });
    storage.setItem(key, JSON.stringify({ ...createFreshProgress(), entryRouteId: "never-played" }));
    const conflict = await a.load();
    const snapshot = { ...expected(conflict), revision: conflict.record.revision, sources: conflict.sources };
    const result = await a.clearRecovery(snapshot);
    assert.equal(result.committed, true);
    assert.equal(result.status, "legacy-changed");
    assert.deepEqual(result.record.recovery, []);
    assert.equal(result.progress.entryRouteId, null);
    assert.equal((await a.clearRecovery(snapshot)).committed, undefined);
  });

  it("reports confirmed aborts without changing the committed record", async () => {
    const { a, adapter } = setup();
    const initial = await a.load();
    assert.equal((await a.update(expected(initial), page("name-lines"))).committed, true);
    adapter.failNext();
    const result = await a.update(expected(initial), page("why-court"));
    assert.equal(result.status, "unavailable");
    assert.equal(result.confirmedAbort, true);
    assert.equal(result.committed, undefined);
    assert.deepEqual(adapter.get(key).progress.lessonProgress["court-orientation"].requiredPages, ["name-lines"]);
    assert.equal((await a.update(expected(initial), page("why-court"))).committed, true);
  });

  it("keeps study namespaces isolated", async () => {
    const { a, create } = setup();
    const studies = ["baseline", "discovery", "atlas"].map((condition) => create(`learn-pickleball:study:${condition}:v2`));
    const snapshots = await Promise.all([a, ...studies].map((store) => store.load()));
    await Promise.all([a.update(expected(snapshots[0]), page("why-court")),
      ...studies.map((store, index) => store.update(expected(snapshots[index + 1]), page("name-lines")))]);
    assert.deepEqual((await a.load()).progress.lessonProgress["court-orientation"].requiredPages, ["why-court"]);
    for (const store of studies) assert.deepEqual((await store.load()).progress.lessonProgress["court-orientation"].requiredPages, ["name-lines"]);
  });

  it("keeps a committed action when an older tab changes storage during the transaction", async () => {
    const { storage, adapter } = setup();
    let changeSource = false;
    const wrapped = {
      read: (namespace) => adapter.read(namespace),
      async transact(namespace, operation) {
        const result = await adapter.transact(namespace, operation);
        if (changeSource) storage.setItem(key, JSON.stringify(createFreshProgress()));
        return result;
      },
    };
    const store = createProgressStore({ key, lessonIds, storage, adapter: wrapped });
    const initial = await store.load();
    changeSource = true;
    const result = await store.update(expected(initial), page("why-court"));
    assert.equal(result.committed, true);
    assert.equal(result.status, "legacy-changed");
    assert.deepEqual(result.progress.lessonProgress["court-orientation"].requiredPages, ["why-court"]);
    assert.equal((await store.update(expected(initial), page("name-lines"))).status, "legacy-changed");
  });

  it("distinguishes source-read failures before and after a commit", async () => {
    const { storage, adapter } = setup();
    let reads = 0;
    let failAt = 0;
    const failingStorage = { getItem(name) { reads += 1; if (reads === failAt) throw new Error("blocked"); return storage.getItem(name); } };
    const store = createProgressStore({ key, lessonIds, storage: failingStorage, adapter });
    const initial = await store.load();
    failAt = reads + 1;
    const before = await store.update(expected(initial), page("why-court"));
    assert.equal(before.committed, undefined);
    assert.equal(before.confirmedAbort, true);
    assert.deepEqual(adapter.get(key).progress.lessonProgress, {});
    failAt = reads + 3;
    const after = await store.update(expected(initial), page("why-court"));
    assert.equal(after.committed, true);
    assert.equal(after.status, "unavailable");
    assert.deepEqual(adapter.get(key).progress.lessonProgress["court-orientation"].requiredPages, ["why-court"]);
  });

  it("does not claim success when a committed transaction loses its acknowledgement", async () => {
    const { storage, adapter } = setup();
    let loseAcknowledgement = false;
    const wrapped = {
      read: (namespace) => adapter.read(namespace),
      async transact(namespace, operation) {
        const result = await adapter.transact(namespace, operation);
        if (loseAcknowledgement) throw new Error("connection lost");
        return result;
      },
    };
    const store = createProgressStore({ key, lessonIds, storage, adapter: wrapped });
    const initial = await store.load();
    loseAcknowledgement = true;
    const result = await store.update(expected(initial), { type: "page-answer", lessonId: "court-orientation", pageId: "court-recall", activityId: "check", correct: false });
    assert.equal(result.status, "unavailable");
    assert.equal(result.confirmedAbort, false);
    assert.equal(result.committed, undefined);
    assert.equal(adapter.get(key).progress.lessonProgress["court-orientation"].attempts.check.count, 1);
  });
});
