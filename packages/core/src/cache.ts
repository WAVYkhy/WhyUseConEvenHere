const MAX_RECENT = 40;

const IDB_NAME = "koreanEmoticonsCache";
const IDB_VERSION = 1;
const IDB_STORE = "blobs";

interface CachedBlobRecord {
    key: string;
    blob: Blob;
    size: number;
    updatedAt: number;
    lastAccessedAt: number;
}

let dbPromise: Promise<IDBDatabase> | null = null;

function openCacheDb(): Promise<IDBDatabase> {
    if (dbPromise) return dbPromise;

    dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open(IDB_NAME, IDB_VERSION);
        req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains(IDB_STORE)) {
                db.createObjectStore(IDB_STORE, { keyPath: "key" });
            }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => {
            dbPromise = null;
            reject(req.error ?? new Error("Failed to open IndexedDB cache"));
        };
    });

    return dbPromise;
}

export async function getCachedBlob(key: string): Promise<Blob | null> {
    try {
        const db = await openCacheDb();
        return await new Promise((resolve, reject) => {
            const tx = db.transaction(IDB_STORE, "readonly");
            const store = tx.objectStore(IDB_STORE);
            const req = store.get(key);
            req.onsuccess = () => {
                const record = req.result as CachedBlobRecord | undefined;
                resolve(record?.blob ?? null);
            };
            req.onerror = () => reject(req.error ?? new Error("IndexedDB get failed"));
            tx.onabort = () => reject(tx.error ?? new Error("IndexedDB get aborted"));
            tx.onerror = () => reject(tx.error ?? new Error("IndexedDB get transaction failed"));
        });
    } catch {
        return null;
    }
}

export async function putCachedBlob(key: string, blob: Blob): Promise<void> {
    try {
        const db = await openCacheDb();
        const now = Date.now();
        await new Promise<void>((resolve, reject) => {
            const tx = db.transaction(IDB_STORE, "readwrite");
            const store = tx.objectStore(IDB_STORE);
            const record: CachedBlobRecord = {
                key,
                blob,
                size: blob.size,
                updatedAt: now,
                lastAccessedAt: now,
            };
            const req = store.put(record);
            req.onsuccess = () => resolve();
            req.onerror = () => reject(req.error ?? new Error("IndexedDB put failed"));
            tx.onabort = () => reject(tx.error ?? new Error("IndexedDB put aborted"));
            tx.onerror = () => reject(tx.error ?? new Error("IndexedDB put transaction failed"));
        });
    } catch {
        // Cache writes are best-effort; never block sending on quota/IDB errors.
    }
}

export async function deleteCachedBlob(key: string): Promise<void> {
    try {
        const db = await openCacheDb();
        await new Promise<void>((resolve, reject) => {
            const tx = db.transaction(IDB_STORE, "readwrite");
            const store = tx.objectStore(IDB_STORE);
            const req = store.delete(key);
            req.onsuccess = () => resolve();
            req.onerror = () => reject(req.error ?? new Error("IndexedDB delete failed"));
            tx.onabort = () => reject(tx.error ?? new Error("IndexedDB delete aborted"));
            tx.onerror = () => reject(tx.error ?? new Error("IndexedDB delete transaction failed"));
        });
    } catch {
        // Ignore cleanup errors.
    }
}

export async function deleteCachedBlobsByPrefix(prefix: string): Promise<void> {
    try {
        const db = await openCacheDb();
        await new Promise<void>((resolve, reject) => {
            const tx = db.transaction(IDB_STORE, "readwrite");
            const store = tx.objectStore(IDB_STORE);
            const req = store.openCursor();
            req.onsuccess = () => {
                const cursor = req.result;
                if (!cursor) {
                    resolve();
                    return;
                }
                if (typeof cursor.key === "string" && cursor.key.includes(prefix)) {
                    cursor.delete();
                }
                cursor.continue();
            };
            req.onerror = () => reject(req.error ?? new Error("IndexedDB cursor failed"));
            tx.onabort = () => reject(tx.error ?? new Error("IndexedDB cursor aborted"));
            tx.onerror = () => reject(tx.error ?? new Error("IndexedDB cursor transaction failed"));
        });
    } catch {
        // Ignore cleanup errors.
    }
}

export async function clearBinaryCache(): Promise<void> {
    const db = await openCacheDb();
    await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, "readwrite");
        const store = tx.objectStore(IDB_STORE);
        const req = store.clear();
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error ?? new Error("IndexedDB clear failed"));
        tx.onabort = () => reject(tx.error ?? new Error("IndexedDB clear aborted"));
        tx.onerror = () => reject(tx.error ?? new Error("IndexedDB clear transaction failed"));
    });
}

export async function getCacheStats(): Promise<{ count: number; bytes: number }> {
    try {
        const db = await openCacheDb();
        return await new Promise((resolve, reject) => {
            const tx = db.transaction(IDB_STORE, "readonly");
            const store = tx.objectStore(IDB_STORE);
            const req = store.openCursor();
            let count = 0;
            let bytes = 0;
            req.onsuccess = () => {
                const cursor = req.result;
                if (!cursor) {
                    resolve({ count, bytes });
                    return;
                }
                const record = cursor.value as CachedBlobRecord | undefined;
                count += 1;
                bytes += record?.size ?? record?.blob?.size ?? 0;
                cursor.continue();
            };
            req.onerror = () => reject(req.error ?? new Error("IndexedDB stats failed"));
            tx.onabort = () => reject(tx.error ?? new Error("IndexedDB stats aborted"));
            tx.onerror = () => reject(tx.error ?? new Error("IndexedDB stats transaction failed"));
        });
    } catch {
        return { count: 0, bytes: 0 };
    }
}

export function dedupeKeys(keys: string[]): string[] {
    const seen = new Set<string>();
    const result: string[] = [];
    for (const k of keys) {
        if (typeof k === "string" && k.length > 0 && !seen.has(k)) {
            seen.add(k);
            result.push(k);
        }
    }
    return result;
}

export function addRecentKey(current: string[], itemKey: string): string[] {
    return dedupeKeys([itemKey, ...current]).slice(0, MAX_RECENT);
}

export function toggleFavoriteKey(current: string[], itemKey: string): string[] {
    const deduped = dedupeKeys(current);
    if (deduped.includes(itemKey)) {
        return deduped.filter(k => k !== itemKey);
    }
    return [itemKey, ...deduped];
}
