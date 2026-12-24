const DB_NAME = "privatelink-id";
const STORE = "keys";
const IDENTITY = "identity";
const ALGORITHM = { name: "ECDSA", namedCurve: "P-256" };

let identityPromise;

function openDB() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function hardenIdentity(existing) {
  let keyPair = existing;
  let privateKey = existing?.privateKey;
  if (!privateKey) {
    keyPair = await crypto.subtle.generateKey(ALGORITHM, false, ["sign", "verify"]);
    privateKey = keyPair.privateKey;
  } else if (privateKey.extractable) {
    // Preserve the public identity and clear the temporary migration buffer.
    const encoded = await crypto.subtle.exportKey("pkcs8", privateKey);
    try {
      privateKey = await crypto.subtle.importKey("pkcs8", encoded, ALGORITHM, false, ["sign"]);
    } finally {
      new Uint8Array(encoded).fill(0);
    }
  }

  const publicKeyRaw = keyPair.publicKeyRaw ??
    new Uint8Array(await crypto.subtle.exportKey("raw", keyPair.publicKey));
  return { privateKey, publicKey: keyPair.publicKey, publicKeyRaw };
}

function readIdentity(db) {
  return new Promise((resolve, reject) => {
    const request = db.transaction(STORE).objectStore(STORE).get(IDENTITY);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function isHardened(record) {
  return record?.privateKey?.extractable === false && record.publicKey && record.publicKeyRaw;
}

function persistIdentity(db, candidate) {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE, "readwrite");
    const store = transaction.objectStore(STORE);
    const request = store.get(IDENTITY);
    let selected;
    request.onsuccess = () => {
      // Another tab may have completed the migration or first launch.
      if (isHardened(request.result)) {
        selected = request.result;
      } else {
        selected = candidate;
        store.put(candidate, IDENTITY);
      }
    };
    transaction.oncomplete = () => resolve(selected);
    transaction.onabort = () => reject(transaction.error);
  });
}

async function initializeIdentity() {
  let db;
  let existing;
  try {
    db = await openDB();
    existing = await readIdentity(db);
  } catch (error) {
    console.warn("IndexedDB unavailable. Using an in-memory device identity.", error);
    db?.close();
    return hardenIdentity();
  }

  try {
    if (isHardened(existing)) return existing;
    const candidate = await hardenIdentity(existing?.publicKey ? existing : undefined);
    return await persistIdentity(db, candidate);
  } finally {
    db.close();
  }
}

export function loadOrCreateIdentity() {
  identityPromise ??= initializeIdentity().catch((error) => {
    identityPromise = undefined;
    throw error;
  });
  return identityPromise;
}
