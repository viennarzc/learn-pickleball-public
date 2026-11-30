export const PROGRESS_DATABASE = "learn-pickleball-progress";
export const PROGRESS_STORE = "progress";
export const DATABASE_VERSION = 1;

export function createIndexedDBAdapter({ indexedDB, onBlocked = () => {}, onVersionChange = () => {}, onClose = () => {} }) {
  let connection;
  let opening;
  let closingForUpgrade = false;
  let versionChanged = false;
  const pendingTransactions = new Set();

  function open() {
    if (versionChanged) return Promise.reject(Object.assign(new Error("The database version changed"), { name: "VersionError" }));
    if (connection) return Promise.resolve(connection);
    if (opening) return opening;
    opening = new Promise((resolve, reject) => {
      if (!indexedDB) { reject(new Error("IndexedDB is unavailable")); return; }
      let request;
      try { request = indexedDB.open(PROGRESS_DATABASE, DATABASE_VERSION); }
      catch (error) { reject(error); return; }
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(PROGRESS_STORE)) request.result.createObjectStore(PROGRESS_STORE);
      };
      request.onblocked = () => onBlocked();
      request.onerror = () => reject(request.error || new Error("Database open failed"));
      request.onsuccess = () => {
        connection = request.result;
        closingForUpgrade = false;
        connection.onversionchange = () => {
          closingForUpgrade = true;
          versionChanged = true;
          connection.close();
          connection = null;
          onVersionChange();
        };
        connection.onclose = () => {
          connection = null;
          if (!closingForUpgrade) {
            for (const rejectPending of pendingTransactions) rejectPending(new Error("Database connection closed before the save was confirmed"));
            pendingTransactions.clear();
            onClose();
          }
        };
        resolve(connection);
      };
    }).finally(() => { opening = null; });
    return opening;
  }

  async function read(key) {
    const database = await open();
    return new Promise((resolve, reject) => {
      let request;
      try { request = database.transaction(PROGRESS_STORE, "readonly").objectStore(PROGRESS_STORE).get(key); }
      catch (error) { reject(error); return; }
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error("Database read failed"));
    });
  }

  // operation must finish synchronously while the get request is active.
  async function transact(key, operation) {
    const database = await open();
    return new Promise((resolve, reject) => {
      let transaction;
      let outcome;
      let failure;
      const rejectPending = (error) => { pendingTransactions.delete(rejectPending); reject(error); };
      try {
        transaction = database.transaction(PROGRESS_STORE, "readwrite");
        pendingTransactions.add(rejectPending);
        const store = transaction.objectStore(PROGRESS_STORE);
        const request = store.get(key);
        request.onsuccess = () => {
          try {
            const decision = operation(request.result);
            outcome = decision.result;
            if (Object.hasOwn(decision, "record")) store.put(decision.record, key);
          } catch (error) {
            failure = error;
            transaction.abort();
          }
        };
        transaction.oncomplete = () => { pendingTransactions.delete(rejectPending); resolve(outcome); };
        transaction.onabort = () => rejectPending(Object.assign(failure || transaction.error || new Error("Transaction aborted"), { confirmedAbort: true }));
      } catch (error) {
        rejectPending(Object.assign(error, { confirmedAbort: true }));
      }
    });
  }

  return { open, read, transact };
}
