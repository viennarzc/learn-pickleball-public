import { createFreshProgress, isCurrentProgress, normalizeProgress } from "./progress.js?v=27";
import { applyProgressAction } from "./progress-service.js?v=27";
import { createIndexedDBAdapter } from "./indexeddb-adapter.js?v=27";

export const coordinatedKey = (key) => `${key}:coordinated`;
const isRecord = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const optionalField = (object, name, valid) => object[name] === undefined || valid(object[name]);
const stringArray = (value) => Array.isArray(value) && value.every((item) => typeof item === "string");
const sameSources = (a, b) => a?.plain === b?.plain && a?.coordinated === b?.coordinated;
const clone = (value) => JSON.parse(JSON.stringify(value));
const newId = () => globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;

function normalizeStored(value, lessonIds) {
  if (!isRecord(value) || !isCurrentProgress(value)) return null;
  if (!["placementAnswers", "diagnosticAnswers", "lessonProgress"].every((name) => optionalField(value, name, isRecord))) return null;
  if (!["courtVisited", "earnedStickers"].every((name) => optionalField(value, name, stringArray))) return null;
  if (!optionalField(value, "practiceLogs", Array.isArray)) return null;
  if (!["courtExplored", "courtKnowledgePassed"].every((name) => optionalField(value, name, (item) => typeof item === "boolean"))) return null;
  if (!["entryRouteId", "activePlaylistId"].every((name) => optionalField(value, name, (item) => item === null || typeof item === "string"))) return null;
  if (!optionalField(value, "lastViewedRoute", (item) => typeof item === "string")) return null;
  for (const [id, lesson] of Object.entries(value.lessonProgress || {})) {
    if (!lessonIds.has(id)) continue;
    if (!isRecord(lesson)) return null;
    if (!["requiredPages", "optionalPages"].every((name) => optionalField(lesson, name, stringArray))) return null;
    if (!optionalField(lesson, "practiceLogs", Array.isArray) || !optionalField(lesson, "attempts", isRecord)) return null;
    if (!optionalField(lesson, "conceptUnderstood", (item) => typeof item === "boolean")) return null;
    if (!Object.values(lesson.attempts || {}).every((attempt) => isRecord(attempt)
      && Number.isSafeInteger(attempt.count) && attempt.count >= 0 && typeof attempt.correct === "boolean")) return null;
  }
  const normalized = normalizeProgress(value, lessonIds);
  const lessonProgress = { ...(value.lessonProgress || {}) };
  for (const [id, lesson] of Object.entries(normalized.lessonProgress)) {
    lessonProgress[id] = { ...value.lessonProgress[id], ...lesson };
  }
  return { ...value, ...normalized, lessonProgress };
}

function parseProgress(raw, lessonIds) {
  if (raw === null) return null;
  try { return normalizeStored(JSON.parse(raw), lessonIds); } catch { return null; }
}

function sourceCandidates(sources, lessonIds) {
  const plain = parseProgress(sources.plain, lessonIds);
  let coordinated = null;
  try {
    const value = JSON.parse(sources.coordinated);
    if (isRecord(value) && value.schema === 1 && Number.isSafeInteger(value.generation) && value.generation >= 0
      && (typeof value.legacyRaw === "string" || value.legacyRaw === null) && Array.isArray(value.recovery)) {
      const progress = normalizeStored(value.progress, lessonIds);
      if (progress) coordinated = { progress, generation: value.generation, recovery: value.recovery, legacyRaw: value.legacyRaw };
    }
  } catch { /* Keep unreadable source bytes available for download. */ }
  return { plain, coordinated, recommended: coordinated && coordinated.legacyRaw === sources.plain ? "coordinated" : null };
}

function validRecord(record, lessonIds) {
  if (!isRecord(record) || record.format !== 1 || typeof record.id !== "string"
    || !Number.isSafeInteger(record.generation) || record.generation < 0
    || !Number.isSafeInteger(record.revision) || record.revision < 0
    || !isRecord(record.placement) || typeof record.placement.token !== "string"
    || !Number.isSafeInteger(record.placement.revision) || record.placement.revision < 0
    || !isRecord(record.sources) || ![record.sources.plain, record.sources.coordinated].every((item) => item === null || typeof item === "string")
    || !Array.isArray(record.recovery)) return null;
  const progress = normalizeStored(record.progress, lessonIds);
  return progress ? { ...record, progress } : null;
}

export function createProgressStore({ key, lessonIds, storage, indexedDB, adapter, BroadcastChannel: Channel, onStatus = () => {} }) {
  const recordKey = coordinatedKey(key);
  let cache = { status: "loading" };
  let loadSequence = 0;
  let appliedLoadSequence = 0;
  const listeners = new Set();
  const database = adapter || createIndexedDBAdapter({
    indexedDB,
    onBlocked: () => onStatus("upgrade-blocked"),
    onVersionChange: () => onStatus("version-change"),
    onClose: () => onStatus("unavailable"),
  });
  let channel;
  try {
    if (Channel) {
      channel = new Channel("learn-pickleball-progress");
      channel.onmessage = (event) => { if (event.data?.key === key) listeners.forEach((listener) => listener()); };
    }
  } catch { /* A later visibility refresh still reads the latest record. */ }

  function readSources() {
    if (!storage) throw new Error("LocalStorage unavailable");
    return { plain: storage.getItem(key), coordinated: storage.getItem(recordKey) };
  }

  function remember(result, { fromLoad = false } = {}) {
    if (result.committed && !fromLoad && cache.record && result.record && cache.record.id !== result.record.id) return result;
    if (result.record && cache.record?.id === result.record.id && cache.record.revision > result.record.revision) {
      return result.committed ? result : { ...cache, status: result.status, confirmedAbort: result.confirmedAbort };
    }
    const { committed, value, confirmedAbort, ...snapshot } = result;
    if (committed && !fromLoad) appliedLoadSequence = ++loadSequence;
    cache = snapshot;
    return result;
  }

  function describe(record, sources) {
    const valid = validRecord(record, lessonIds);
    if (!valid) return { status: "invalid", rawRecord: record };
    const candidates = sourceCandidates(sources, lessonIds);
    return { status: sameSources(valid.sources, sources) ? "ready" : "legacy-changed", record: valid,
      progress: valid.progress, generation: valid.generation, sources, candidates };
  }

  function initialRecord(sources, choice, candidates) {
    const selected = choice === "plain" ? { progress: candidates.plain, generation: 0, recovery: [] }
      : choice === "coordinated" ? candidates.coordinated : { progress: createFreshProgress(), generation: 0, recovery: [] };
    if (!selected?.progress) return null;
    return { format: 1, id: newId(), generation: selected.generation, revision: 0,
      placement: { token: newId(), revision: 0 }, progress: selected.progress, sources,
      recovery: clone(selected.recovery || []) };
  }

  async function load() {
    const sequence = ++loadSequence;
    const result = await loadCurrent();
    if (sequence < appliedLoadSequence) return cache;
    appliedLoadSequence = sequence;
    return remember(result, { fromLoad: true });
  }

  async function loadCurrent() {
    let record;
    try { record = await database.read(key); }
    catch (error) { return { ...cache, status: error?.name === "VersionError" ? "version-change" : "unavailable" }; }
    let sources;
    try { sources = readSources(); }
    catch { return { ...cache, ...(record && validRecord(record, lessonIds) ? { record, progress: validRecord(record, lessonIds).progress, generation: record.generation } : {}), status: "unavailable" }; }
    if (record !== undefined) return describe(record, sources);
    const candidates = sourceCandidates(sources, lessonIds);
    if (sources.plain !== null || sources.coordinated !== null) return { status: "import-choice", sources, candidates };
    return initialize("fresh", { sources }, { publish: false });
  }

  async function initialize(choice, expected, { publish = true } = {}) {
    const finish = (result) => publish ? remember(result) : result;
    let sources;
    try { sources = readSources(); } catch { return finish({ ...cache, status: "unavailable" }); }
    if (!expected || !sameSources(sources, expected.sources)) return load();
    const candidates = sourceCandidates(sources, lessonIds);
    if (!["fresh", "plain", "coordinated"].includes(choice)) return { status: "invalid-choice" };
    const next = initialRecord(sources, choice, candidates);
    if (!next) return { ...cache, status: "invalid-choice" };
    let result;
    try {
      result = await database.transact(key, (existing) => existing === undefined
        ? { record: next, result: { record: next, committed: true } }
        : { result: { record: existing, committed: false } });
    } catch (error) { return finish({ ...cache, status: "unavailable", confirmedAbort: Boolean(error.confirmedAbort) }); }
    if (result.committed) {
      try { channel?.postMessage({ key }); } catch { /* Visibility refresh provides another hint. */ }
    }
    try { return finish({ ...describe(result.record, readSources()), committed: result.committed }); }
    catch { return finish({ ...describe(result.record, sources), status: "unavailable", committed: result.committed }); }
  }

  async function update(expected, action, { reset = false } = {}) {
    let sources;
    try { sources = readSources(); } catch { return remember({ ...cache, status: "unavailable", confirmedAbort: true }); }
    let result;
    try {
      result = await database.transact(key, (stored) => {
        if (stored === undefined) return { result: { status: "missing" } };
        const current = describe(stored, sources);
        if (current.status !== "ready") return { result: current };
        const record = current.record;
        if (!expected || record.id !== expected.id || record.generation !== expected.generation) return { result: { ...current, status: "reset-conflict" } };
        const placementAction = ["set-entry", "placement-restart", "diagnostic-answer"].includes(action?.type);
        if (placementAction && (record.placement.token !== expected.placement?.token
          || (action.type !== "diagnostic-answer" && record.placement.revision !== expected.placement?.revision))) {
          return { result: { ...current, status: "placement-conflict" } };
        }
        const next = clone(record);
        let value = null;
        if (reset) {
          next.progress = createFreshProgress();
          next.generation += 1;
          next.placement = { token: newId(), revision: 0 };
          next.recovery = [];
        } else {
          value = applyProgressAction(next.progress, action);
          if (placementAction) {
            next.placement.revision += 1;
            if (action.type !== "diagnostic-answer") next.placement.token = action.token;
          }
        }
        next.revision += 1;
        return { record: next, result: { record: next, value, committed: true } };
      });
    } catch (error) { return remember({ ...cache, status: "unavailable", confirmedAbort: Boolean(error.confirmedAbort) }); }
    if (!result.committed) {
      if (result.status === "missing") {
        const latest = await load();
        return { ...latest, status: latest.status === "ready" ? "reset-conflict" : latest.status, committed: false };
      }
      return remember(result);
    }
    try { channel?.postMessage({ key }); } catch { /* Visibility refresh provides another hint. */ }
    try { return remember({ ...describe(result.record, readSources()), value: result.value, committed: true }); }
    catch { return remember({ ...describe(result.record, sources), value: result.value, committed: true, status: "unavailable" }); }
  }

  async function resolveLegacy(choice, expected) {
    let sources;
    try { sources = readSources(); } catch { return remember({ ...cache, status: "unavailable" }); }
    if (!expected || !sameSources(sources, expected.sources)) return load();
    const candidates = sourceCandidates(sources, lessonIds);
    if (!["current", "plain", "coordinated", "fresh"].includes(choice)) return { ...cache, status: "invalid-choice" };
    if ((choice === "plain" && !candidates.plain) || (choice === "coordinated" && !candidates.coordinated)) return { ...cache, status: "invalid-choice" };
    let result;
    try {
      result = await database.transact(key, (stored) => {
        const current = describe(stored, sources);
        const record = current.record;
        if (!record || current.status !== "legacy-changed" || record.id !== expected.id
          || record.generation !== expected.generation || record.revision !== expected.revision) return { result: current };
        const next = clone(record);
        next.recovery.push({ progress: record.progress, sources });
        if (choice === "plain") next.progress = candidates.plain;
        if (choice === "coordinated") next.progress = candidates.coordinated.progress;
        if (choice === "fresh") next.progress = createFreshProgress();
        next.sources = sources;
        next.generation += 1;
        next.revision += 1;
        next.placement = { token: newId(), revision: 0 };
        return { record: next, result: { record: next, committed: true } };
      });
    } catch (error) { return remember({ ...cache, status: "unavailable", confirmedAbort: Boolean(error.confirmedAbort) }); }
    if (!result.committed) return remember(result);
    try { channel?.postMessage({ key }); } catch { /* Visibility refresh provides another hint. */ }
    try { return remember({ ...describe(result.record, readSources()), committed: true }); }
    catch { return remember({ ...describe(result.record, sources), status: "unavailable", committed: true }); }
  }

  async function clearRecovery(expected) {
    let sources;
    try { sources = readSources(); } catch { return remember({ ...cache, status: "unavailable" }); }
    if (!expected || !sameSources(sources, expected.sources)) return load();
    let result;
    try {
      result = await database.transact(key, (stored) => {
        const current = describe(stored, sources);
        const record = current.record;
        if (!record || record.id !== expected.id || record.generation !== expected.generation
          || record.revision !== expected.revision) return { result: current };
        const next = { ...record, revision: record.revision + 1, recovery: [] };
        return { record: next, result: { record: next, committed: true } };
      });
    } catch (error) { return remember({ ...cache, status: "unavailable", confirmedAbort: Boolean(error.confirmedAbort) }); }
    if (!result.committed) return remember(result);
    try { channel?.postMessage({ key }); } catch { /* Visibility refresh provides another hint. */ }
    try { return remember({ ...describe(result.record, readSources()), committed: true }); }
    catch { return remember({ ...describe(result.record, sources), status: "unavailable", committed: true }); }
  }

  return { recordKey, read: () => cache, load, initialize, update, resolveLegacy, clearRecovery,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); } };
}
