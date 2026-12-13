/**
 * Minimal IndexedDB key/value wrapper for BIOS and memory card persistence.
 */
const DB_NAME = 'ps1-web';
const STORE = 'files';

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  dbPromise ??= new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

async function request<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest): Promise<T> {
  const db = await openDb();
  return new Promise<T>((resolve, reject) => {
    const req = run(db.transaction(STORE, mode).objectStore(STORE));
    req.onsuccess = () => resolve(req.result as T);
    req.onerror = () => reject(req.error);
  });
}

const getItem = <T>(key: string) => request<T | undefined>('readonly', (s) => s.get(key));
const putItem = (key: string, value: unknown) => request<unknown>('readwrite', (s) => s.put(value, key));

export const loadBios = () => getItem<Uint8Array>('bios');
export const saveBios = (data: Uint8Array) => putItem('bios', data);
export const loadMemoryCard = () => getItem<Uint8Array>('memcard1');
export const saveMemoryCard = (data: Uint8Array) => putItem('memcard1', data);
