import assert from "node:assert/strict";
import { after, before, it } from "node:test";
import { fileURLToPath } from "node:url";
import { launchBrowser } from "./browser.js";
import { startStaticServer } from "./static-server.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const saved = `(new Promise((resolve, reject) => {
  const open = indexedDB.open("learn-pickleball-progress", 1);
  open.onerror = () => reject(open.error);
  open.onsuccess = () => {
    const db = open.result;
    const request = db.transaction("progress").objectStore("progress").get("learn-pickleball:v2");
    request.onsuccess = () => { resolve(request.result); db.close(); };
    request.onerror = () => { reject(request.error); db.close(); };
  };
}))`;
function hasPage(record, id) {
  return Boolean(record?.progress?.lessonProgress?.["court-orientation"]?.requiredPages?.includes(id));
}

async function waitForSaved(page, predicate, { timeout = 5_000 } = {}) {
  const deadline = Date.now() + timeout;
  let record;
  do {
    record = await page.evaluate(saved);
    if (predicate(record)) return record;
    await new Promise((resolve) => setTimeout(resolve, 25));
  } while (Date.now() <= deadline);
  throw new Error(`Timed out waiting for saved progress: ${JSON.stringify(record)}`);
}
const ready = 'document.querySelector("main") && document.querySelector("#storage-notice").hidden';
let browser;
let server;

before(async () => { server = await startStaticServer(ROOT); browser = await launchBrowser(); });
after(async () => { await browser?.close(); await server?.close(); });

async function openPair(firstHash, secondHash, options) {
  const first = await browser.newPage();
  const second = await first.newSibling(options);
  await Promise.all([first.goto(`${server.url}/${firstHash}`), second.goto(`${server.url}/${secondHash}`)]);
  await Promise.all([first.waitFor(ready), second.waitFor(ready)]);
  return { first, second };
}

async function installRepository(page) {
  await page.evaluate(`(async () => {
    const [{ createProgressStore }, { getAllLessons }] = await Promise.all([import('/content/progress-store.js'), import('/content/curriculum.js')]);
    window.testRepository = createProgressStore({ key: "learn-pickleball:v2", lessonIds: new Set(getAllLessons().map((lesson) => lesson.id)), storage: localStorage, indexedDB });
    window.testSnapshot = await window.testRepository.load();
    window.testExpected = { id: window.testSnapshot.record.id, generation: window.testSnapshot.generation, placement: window.testSnapshot.record.placement };
  })()`);
}

it("saves overlapping page actions from two tabs without Web Locks", async () => {
  const options = { initScript: 'Object.defineProperty(navigator, "locks", { value: undefined })' };
  const { first, second } = await openPair("#/lesson/court-orientation?page=why-court", "#/lesson/court-orientation?page=name-lines", options);
  try {
    await Promise.all([first.evaluate('document.querySelector(\'[data-action="page-complete"]\').click()'), second.evaluate('document.querySelector(\'[data-action="page-complete"]\').click()')]);
    await waitForSaved(first, (record) => hasPage(record, "why-court") && hasPage(record, "name-lines"));
    await second.waitFor('!!document.querySelector(".lesson-page .is-complete")');
    const record = await first.evaluate(saved);
    assert.deepEqual(record.progress.lessonProgress["court-orientation"].requiredPages.sort(), ["name-lines", "why-court"]);
    assert.equal(await first.evaluate(`localStorage.getItem("learn-pickleball:v2:coordinated")`), null);
    assert.deepEqual([...first.errors, ...second.errors], []);
  } finally { await second.close(); await first.close(); }
});

it("retains competing attempts and practice logs in actual IndexedDB transactions", async () => {
  const { first, second } = await openPair("#/", "#/");
  try {
    await Promise.all([installRepository(first), installRepository(second)]);
    const firstActions = `(async () => {
      await window.testRepository.update(window.testExpected, { type: "page-answer", lessonId: "court-orientation", pageId: "court-recall", activityId: "check", correct: false });
      await window.testRepository.update(window.testExpected, { type: "practice-log", lessonId: "court-orientation", mode: "practice", at: "first" });
    })()`;
    const secondActions = `(async () => {
      await window.testRepository.update(window.testExpected, { type: "page-answer", lessonId: "court-orientation", pageId: "court-recall", activityId: "check", correct: true });
      await window.testRepository.update(window.testExpected, { type: "practice-log", lessonId: "court-orientation", mode: "practice", at: "second" });
    })()`;
    await Promise.all([first.evaluate(firstActions), second.evaluate(secondActions)]);
    const record = await first.evaluate(saved);
    assert.deepEqual(record.progress.lessonProgress["court-orientation"].attempts.check, { count: 2, correct: true });
    assert.deepEqual(record.progress.practiceLogs.map((entry) => entry.at).sort(), ["first", "second"]);
    assert.deepEqual(record.progress.lessonProgress["court-orientation"].practiceLogs, record.progress.practiceLogs);
  } finally { await second.close(); await first.close(); }
});

it("rejects an action captured before a reset", async () => {
  const { first, second } = await openPair("#/", "#/");
  try {
    await Promise.all([installRepository(first), installRepository(second)]);
    const result = await first.evaluate('window.testRepository.update(window.testExpected, null, { reset: true })');
    assert.equal(result.committed, true);
    const stale = await second.evaluate('window.testRepository.update(window.testExpected, { type: "page-complete", lessonId: "court-orientation", pageId: "why-court" })');
    assert.equal(stale.status, "reset-conflict");
    assert.deepEqual((await first.evaluate(saved)).progress.lessonProgress, {});
  } finally { await second.close(); await first.close(); }
});

it("offers an explicit import and keeps the original LocalStorage copy", async () => {
  const first = await browser.newPage();
  const second = await first.newSibling();
  try {
    await first.goto(`${server.url}/learn-pickleball/`);
    await first.evaluate(`localStorage.setItem("learn-pickleball:v2", JSON.stringify({ version: 2, lessonProgress: { "court-orientation": { requiredPages: ["why-court"] } } }))`);
    const original = await first.evaluate(`localStorage.getItem("learn-pickleball:v2")`);
    await second.goto(`${server.url}/#/progress`);
    await second.waitFor('!document.querySelector("[data-storage-recovery]").hidden');
    assert.match(await second.evaluate('document.querySelector("#storage-notice").textContent'), /choose a copy/);
    await second.evaluate('document.querySelector(\'[data-action="storage-plain"]\').click()');
    await second.waitFor(ready);
    assert.equal(hasPage(await second.evaluate(saved), "why-court"), true);
    assert.equal(await second.evaluate(`localStorage.getItem("learn-pickleball:v2")`), original);
  } finally { await second.close(); await first.close(); }
});

it("requires another import choice after only the database record is removed", async () => {
  const first = await browser.newPage();
  const second = await first.newSibling();
  try {
    await first.goto(`${server.url}/learn-pickleball/`);
    await first.evaluate(`localStorage.setItem("learn-pickleball:v2", JSON.stringify({ version: 2, lessonProgress: { "court-orientation": { requiredPages: ["why-court"] } } }))`);
    await second.goto(`${server.url}/#/progress`);
    await second.waitFor('!document.querySelector("[data-storage-recovery]").hidden');
    await second.evaluate('document.querySelector(\'[data-action="storage-plain"]\').click()');
    await second.waitFor(ready);
    await second.evaluate('document.querySelector(\'[data-action="reset-arm"]\').click(); document.querySelector(\'[data-action="reset-confirm"]\').click()');
    await waitForSaved(second, (record) => record?.generation === 1);
    await second.evaluate(`new Promise((resolve, reject) => {
      const open = indexedDB.open("learn-pickleball-progress", 1);
      open.onsuccess = () => { const db = open.result; const tx = db.transaction("progress", "readwrite"); tx.objectStore("progress").delete("learn-pickleball:v2"); tx.oncomplete = () => { db.close(); resolve(); }; tx.onabort = () => reject(tx.error); };
    })`);
    const third = await first.newSibling();
    try {
      await third.goto(`${server.url}/#/progress`);
      await third.waitFor('!document.querySelector("[data-storage-recovery]").hidden');
      assert.match(await third.evaluate('document.querySelector("#storage-notice").textContent'), /Earlier progress was found/);
      await third.evaluate('document.querySelector(\'[data-action="storage-fresh"]\').click()');
      await third.waitFor(ready);
      assert.equal(hasPage(await third.evaluate(saved), "why-court"), false);
    } finally { await third.close(); }
  } finally { await second.close(); await first.close(); }
});

it("stops when an old tab changes a source and retains the saved copy", async () => {
  const { first, second } = await openPair("#/lesson/court-orientation?page=why-court", "#/lesson/court-orientation?page=name-lines");
  try {
    await first.evaluate('document.querySelector(\'[data-action="page-complete"]\').click()');
    await waitForSaved(first, (record) => hasPage(record, "why-court"));
    await first.evaluate(`localStorage.setItem("learn-pickleball:v2", JSON.stringify({ version: 2, entryRouteId: "never-played" }))`);
    await second.waitFor('!document.querySelector("[data-storage-recovery]").hidden');
    await second.evaluate('document.querySelector(\'[data-action="storage-current"]\').click()');
    await second.waitFor(ready);
    const record = await second.evaluate(saved);
    assert.equal(record.progress.entryRouteId, null);
    assert.equal(record.recovery.length, 1);
    assert.equal(JSON.parse(record.recovery[0].sources.plain).entryRouteId, "never-played");
  } finally { await second.close(); await first.close(); }
});

it("keeps navigation and rendering from writing a new revision", async () => {
  const page = await browser.newPage();
  try {
    await page.goto(`${server.url}/#/`);
    await page.waitFor(ready);
    const before = await page.evaluate(saved);
    await page.evaluate('location.hash = "#/library?view=skills"');
    await page.waitFor('document.querySelector("main")?.dataset.view === "library"');
    await page.evaluate('location.hash = "#/learn"');
    await page.waitFor('document.querySelector("main")?.dataset.view === "learn"');
    assert.equal((await page.evaluate(saved)).revision, before.revision);
  } finally { await page.close(); }
});

it("preserves Library search and focus when another tab saves", async () => {
  const { first, second } = await openPair("#/lesson/court-orientation?page=why-court", "#/library?view=skills");
  try {
    await second.evaluate(`(() => { const input = document.querySelector('[data-input="library-query"]'); input.value = "court"; input.dispatchEvent(new Event("input", { bubbles: true })); input.focus(); input.setSelectionRange(2, 2); })()`);
    await first.evaluate('document.querySelector(\'[data-action="page-complete"]\').click()');
    await waitForSaved(first, (record) => hasPage(record, "why-court"));
    await second.evaluate('window.dispatchEvent(new Event("pageshow"))');
    await second.waitFor('document.activeElement?.matches(\'[data-input="library-query"]\')');
    assert.equal(await second.evaluate('document.activeElement.value'), "court");
  } finally { await second.close(); await first.close(); }
});

it("preserves the scoring walkthrough when another tab saves", async () => {
  const { first, second } = await openPair("#/lesson/court-orientation?page=why-court", "#/scoring");
  try {
    await second.evaluate('document.querySelector(\'[data-scoring-control="next"]\').click(); document.querySelector(\'[data-scoring-control="next"]\').click()');
    await first.evaluate('document.querySelector(\'[data-action="page-complete"]\').click()');
    await waitForSaved(first, (record) => hasPage(record, "why-court"));
    await second.evaluate('window.dispatchEvent(new Event("pageshow"))');
    assert.equal(await second.evaluate('document.querySelector("[data-scoring-count]").textContent'), "Step 2 of 6");
  } finally { await second.close(); await first.close(); }
});

it("moves focus to the lesson heading when another tab completes the focused page", async () => {
  const { first, second } = await openPair("#/lesson/court-orientation?page=why-court", "#/lesson/court-orientation?page=why-court");
  try {
    await second.evaluate('document.querySelector(\'[data-action="page-complete"]\').focus()');
    await first.evaluate('document.querySelector(\'[data-action="page-complete"]\').click()');
    await second.waitFor('document.activeElement?.matches("[data-lesson-heading]")');
    assert.equal(await second.evaluate('!!document.querySelector(\'[data-action="page-complete"]\')'), false);
  } finally { await second.close(); await first.close(); }
});

it("lets a learner continue in memory if IndexedDB cannot open", async () => {
  const page = await browser.newPage({ initScript: 'Object.defineProperty(window, "indexedDB", { value: undefined })' });
  try {
    await page.goto(`${server.url}/#/lesson/court-orientation?page=why-court`);
    await page.waitFor('!document.querySelector(\'[data-action="storage-session"]\').hidden');
    await page.evaluate('document.querySelector(\'[data-action="storage-session"]\').click()');
    await page.evaluate('document.querySelector(\'[data-action="page-complete"]\').click()');
    await page.waitFor('!!document.querySelector(".lesson-page .is-complete")');
    assert.match(await page.evaluate('document.querySelector("#storage-notice").textContent'), /only in this tab/);
    assert.equal(await page.evaluate(`localStorage.getItem("learn-pickleball:v2")`), null);
  } finally { await page.close(); }
});

it("retries only the uncommitted tail after a transaction abort", async () => {
  const page = await browser.newPage();
  try {
    await page.goto(`${server.url}/#/lesson/court-orientation?page=why-court`);
    await page.waitFor(ready);
    await page.evaluate(`(() => {
      const put = IDBObjectStore.prototype.put;
      window.putCount = 0;
      IDBObjectStore.prototype.put = function(...args) {
        window.putCount += 1;
        if (window.putCount === 1 || window.putCount === 3) throw new DOMException("Test abort", "QuotaExceededError");
        return put.apply(this, args);
      };
    })()`);
    await page.evaluate('document.querySelector(\'[data-action="page-complete"]\').click()');
    await page.waitFor('document.querySelector("#storage-notice").textContent.includes("only in this tab")');
    await page.evaluate('location.hash = "#/lesson/court-orientation?page=name-lines"');
    await page.waitFor('document.querySelector(\'[data-action="page-complete"]\')?.dataset.page === "name-lines"');
    await page.evaluate('document.querySelector(\'[data-action="page-complete"]\').click()');
    await page.waitFor('!!document.querySelector(".lesson-page .is-complete")');
    await page.evaluate('document.querySelector(\'[data-action="storage-retry"]\').click()');
    await page.waitFor('window.putCount === 3 && !document.querySelector(\'[data-action="storage-retry"]\').hidden');
    let record = await page.evaluate(saved);
    assert.deepEqual(record.progress.lessonProgress["court-orientation"].requiredPages, ["why-court"]);
    await page.evaluate('document.querySelector(\'[data-action="storage-retry"]\').click()');
    try { await waitForSaved(page, (record) => hasPage(record, "name-lines")); }
    catch (error) {
      const state = await page.evaluate('({ puts: window.putCount, notice: document.querySelector("#storage-notice").textContent, hidden: document.querySelector("#storage-notice").hidden })');
      throw new Error(`${error.message}; state: ${JSON.stringify(state)}`);
    }
    await page.waitFor(ready);
    record = await page.evaluate(saved);
    assert.deepEqual(record.progress.lessonProgress["court-orientation"].requiredPages, ["why-court", "name-lines"]);
    assert.equal(await page.evaluate("window.putCount"), 4);
  } finally { await page.close(); }
});

it("does not replay a committed attempt when the post-save source check fails", async () => {
  const page = await browser.newPage();
  try {
    await page.goto(`${server.url}/#/lesson/court-orientation?page=court-recall`);
    await page.waitFor(ready);
    await page.evaluate(`(() => {
      const get = Storage.prototype.getItem;
      let reads = 0;
      Storage.prototype.getItem = function(name) {
        if (name === "learn-pickleball:v2" && ++reads === 2) throw new Error("temporary read failure");
        return get.call(this, name);
      };
    })()`);
    await page.evaluate('document.querySelector(\'[data-action="page-answer"]\').click()');
    await waitForSaved(page, (record) => record?.progress.lessonProgress["court-orientation"]?.attempts["court-recall-check"]?.count === 1);
    await page.evaluate('window.dispatchEvent(new Event("pageshow"))');
    await page.waitFor(ready);
    assert.equal((await page.evaluate(saved)).progress.lessonProgress["court-orientation"].attempts["court-recall-check"].count, 1);
  } finally { await page.close(); }
});

it("rejects a stale reset confirmation after a different tab resets", async () => {
  const { first, second } = await openPair("#/progress", "#/progress", { initScript: 'Object.defineProperty(window, "BroadcastChannel", { value: undefined })' });
  try {
    await second.evaluate('document.querySelector(\'[data-action="reset-arm"]\').click()');
    await first.evaluate('document.querySelector(\'[data-action="reset-arm"]\').click(); document.querySelector(\'[data-action="reset-confirm"]\').click()');
    await waitForSaved(first, (record) => record?.generation === 1);
    await second.evaluate('document.querySelector(\'[data-action="reset-confirm"]\').click()');
    await second.waitFor('!document.querySelector("#storage-notice").hidden');
    assert.match(await second.evaluate('document.querySelector("#storage-notice").textContent'), /changed in another tab/);
    assert.equal((await second.evaluate(saved)).generation, 1);
  } finally { await second.close(); await first.close(); }
});

it("waits for a blocked database upgrade and then opens after the old connection closes", async () => {
  const first = await browser.newPage();
  const second = await first.newSibling({ initScript: `(() => {
    const original = IDBFactory.prototype.open;
    IDBFactory.prototype.open = function(name, version) {
      return original.call(this, name, name === "learn-pickleball-progress" ? 2 : version);
    };
  })()` });
  try {
    await first.goto(`${server.url}/#/`);
    await first.waitFor(ready);
    await first.evaluate(`new Promise((resolve, reject) => {
      const request = indexedDB.open("learn-pickleball-progress", 1);
      request.onsuccess = () => { window.blockingConnection = request.result; resolve(); };
      request.onerror = () => reject(request.error);
    })`);
    await second.goto(`${server.url}/#/`);
    await second.waitFor('document.querySelector("#storage-notice").textContent.includes("preventing a storage update")');
    assert.match(await first.evaluate('document.querySelector("#storage-notice").textContent'), /reloaded/);
    await first.evaluate('window.blockingConnection.close()');
    await second.waitFor(ready);
  } finally { await second.close(); await first.close(); }
});

it("preserves a future-format record and offers a recovery download", async () => {
  const page = await browser.newPage();
  try {
    await page.goto(`${server.url}/#/`);
    await page.waitFor(ready);
    await page.evaluate(`new Promise((resolve, reject) => {
      const open = indexedDB.open("learn-pickleball-progress", 1);
      open.onsuccess = () => { const db = open.result; const tx = db.transaction("progress", "readwrite"); tx.objectStore("progress").put({ format: 99, important: "keep" }, "learn-pickleball:v2"); tx.oncomplete = () => { db.close(); resolve(); }; tx.onabort = () => reject(tx.error); };
    })`);
    await page.goto(`${server.url}/?reload=1#/progress`);
    await page.waitFor('document.querySelector("#storage-notice").textContent.includes("could not be read")');
    assert.deepEqual(await page.evaluate(saved), { format: 99, important: "keep" });
    assert.equal(await page.evaluate('document.querySelector(\'[data-action="download-storage"]\').hidden'), false);
  } finally { await page.close(); }
});

it("suppresses delayed completion feedback after a sibling tab resets", async () => {
  const { first, second } = await openPair("#/lesson/court-orientation?page=why-court", "#/progress");
  try {
    await first.evaluate(`(() => {
      const descriptor = Object.getOwnPropertyDescriptor(IDBTransaction.prototype, "oncomplete");
      Object.defineProperty(IDBTransaction.prototype, "oncomplete", {
        configurable: true,
        get: descriptor.get,
        set(callback) {
          if (window.delayCompletion) {
            window.delayCompletion = false;
            return descriptor.set.call(this, (event) => { window.releaseCompletion = () => callback.call(this, event); });
          }
          return descriptor.set.call(this, callback);
        },
      });
      window.delayCompletion = true;
    })()`);
    await first.evaluate('document.querySelector(\'[data-action="page-complete"]\').click()');
    await waitForSaved(first, (record) => hasPage(record, "why-court"));
    await first.waitFor('typeof window.releaseCompletion === "function"');
    await second.evaluate('document.querySelector(\'[data-action="reset-arm"]\').click(); document.querySelector(\'[data-action="reset-confirm"]\').click()');
    await waitForSaved(second, (record) => record?.generation === 1);
    await first.evaluate('window.releaseCompletion()');
    await first.waitFor('document.querySelector("#storage-notice").textContent.includes("changed in another tab")');
    assert.deepEqual((await first.evaluate(saved)).progress.lessonProgress, {});
    assert.doesNotMatch(await first.evaluate('document.querySelector("#toast-region").textContent'), /Page recorded/);
    assert.equal(await first.evaluate('!!document.querySelector(\'[data-action="page-complete"]\')'), true);
  } finally { await second.close(); await first.close(); }
});

it("keeps a stale-action warning through refresh until a successful retry", async () => {
  const { first, second } = await openPair("#/progress", "#/lesson/court-orientation?page=why-court", { initScript: 'Object.defineProperty(window, "BroadcastChannel", { value: undefined })' });
  try {
    await first.evaluate('document.querySelector(\'[data-action="reset-arm"]\').click(); document.querySelector(\'[data-action="reset-confirm"]\').click()');
    await waitForSaved(first, (record) => record?.generation === 1);
    await second.evaluate('document.querySelector(\'[data-action="page-complete"]\').click()');
    await second.waitFor('document.querySelector("#storage-notice").textContent.includes("changed in another tab") && !document.querySelector("#storage-notice").hidden');
    await second.evaluate('window.dispatchEvent(new Event("pageshow"))');
    await second.waitFor('document.querySelector("#storage-notice").textContent.includes("changed in another tab") && !document.querySelector("#storage-notice").hidden');
    await second.evaluate('document.querySelector(\'[data-action="page-complete"]\').click()');
    await waitForSaved(second, (record) => hasPage(record, "why-court"));
    await second.waitFor('document.querySelector("#storage-notice").hidden');
  } finally { await second.close(); await first.close(); }
});

it("removes recovery copies only after explicit confirmation", async () => {
  const { first, second } = await openPair("#/", "#/progress");
  try {
    await first.evaluate(`localStorage.setItem("learn-pickleball:v2", JSON.stringify({ version: 2, entryRouteId: "never-played" }))`);
    await second.waitFor('!document.querySelector("[data-storage-recovery]").hidden');
    await second.evaluate('document.querySelector(\'[data-action="storage-current"]\').click()');
    await second.waitFor('!!document.querySelector("#app [data-action=cleanup-recovery]")');
    await second.evaluate('window.confirm = () => false; document.querySelector("#app [data-action=cleanup-recovery]").click()');
    assert.equal((await second.evaluate(saved)).recovery.length, 1);
    await second.evaluate('window.confirm = () => true; document.querySelector("#app [data-action=cleanup-recovery]").click()');
    await waitForSaved(second, (record) => record?.recovery.length === 0);
    assert.equal(JSON.parse(await second.evaluate(`localStorage.getItem("learn-pickleball:v2")`)).entryRouteId, "never-played");
  } finally { await second.close(); await first.close(); }
});

it("holds an uncertain commit for review and preserves the session preview", async () => {
  const page = await browser.newPage();
  try {
    await page.goto(`${server.url}/#/lesson/court-orientation?page=court-recall`);
    await page.waitFor(ready);
    await page.evaluate(`(() => {
      const transaction = IDBDatabase.prototype.transaction;
      let interrupt = true;
      IDBDatabase.prototype.transaction = function(store, mode, ...rest) {
        const tx = transaction.call(this, store, mode, ...rest);
        if (mode === "readwrite" && interrupt) {
          interrupt = false;
          const database = this;
          tx.addEventListener("complete", () => database.onclose?.(new Event("close")), { once: true });
        }
        return tx;
      };
    })()`);
    await page.evaluate('document.querySelector(\'[data-action="page-answer"]\').click()');
    await page.waitFor('document.querySelector("#storage-notice").textContent.includes("could not be confirmed")');
    await page.evaluate('document.querySelector(\'[data-action="page-answer"]\').click()');
    await page.waitFor('document.querySelector("#storage-notice").textContent.includes("only in this tab")');
    await page.evaluate('document.querySelector(\'[data-action="storage-retry"]\').click()');
    await page.waitFor('!document.querySelector(\'[data-action="review-saved"]\').hidden');
    await page.evaluate('document.querySelector(\'[data-action="review-saved"]\').click()');
    await page.waitFor('document.querySelector("#storage-notice").textContent.includes("Showing saved progress")');
    await page.evaluate(`(() => {
      const create = URL.createObjectURL;
      URL.createObjectURL = (blob) => { window.downloadedProgress = blob; return create(blob); };
      HTMLAnchorElement.prototype.click = function() {};
      document.querySelector('[data-action="download-storage"]').click();
    })()`);
    const download = await page.evaluate('window.downloadedProgress.text().then(JSON.parse)');
    assert.equal(download.saved.progress.lessonProgress["court-orientation"].attempts["court-recall-check"].count, 1);
    assert.equal(download.sessionProgress.lessonProgress["court-orientation"].attempts["court-recall-check"].count, 2);
    assert.equal(download.pending.length, 2);
    await page.evaluate('document.querySelector(\'[data-action="review-session"]\').click()');
    await page.waitFor('document.querySelector("#storage-notice").textContent.includes("could not be confirmed")');
    assert.equal((await page.evaluate(saved)).progress.lessonProgress["court-orientation"].attempts["court-recall-check"].count, 1);
  } finally { await page.close(); }
});

it("keeps saved progress and reports a failed reset", async () => {
  const page = await browser.newPage();
  try {
    await page.goto(`${server.url}/#/lesson/court-orientation?page=why-court`);
    await page.waitFor(ready);
    await page.evaluate('document.querySelector(\'[data-action="page-complete"]\').click()');
    await waitForSaved(page, (record) => hasPage(record, "why-court"));
    await page.evaluate('location.hash = "#/progress"');
    await page.waitFor('document.querySelector("main")?.dataset.view === "progress"');
    await page.evaluate(`(() => {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function(...args) { throw new DOMException("Test quota", "QuotaExceededError"); };
      window.restorePut = () => { IDBObjectStore.prototype.put = put; };
      document.querySelector('[data-action="reset-arm"]').click();
      document.querySelector('[data-action="reset-confirm"]').click();
    })()`);
    await page.waitFor('document.querySelector("#storage-notice").textContent.includes("could not be reset")');
    assert.equal(hasPage(await page.evaluate(saved), "why-court"), true);
    assert.doesNotMatch(await page.evaluate('document.querySelector("#toast-region").textContent'), /Fresh v2/);
    await page.evaluate('window.restorePut()');
  } finally { await page.close(); }
});
