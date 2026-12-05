// Stockage local des enregistrements (IndexedDB) : ils restent sur l'appareil
// jusqu'à ce que vous les analysiez ou les supprimiez.
// Pendant un enregistrement, chaque morceau audio est aussi sauvegardé au fur et à mesure
// (« brouillon ») pour pouvoir retrouver l'enregistrement si la page se ferme ou plante.

import type { AudioAnalysis } from '@workspace/api-client-react';

export type StoredRecording = {
  id: string;
  name: string;
  title?: string;
  context?: string;
  template?: string;
  createdAt: string;
  durationSec: number;
  mimeType: string;
  blob: Blob;
  analyzedAt?: string;
};

export type Draft = {
  id: string;
  name: string;
  title?: string;
  context?: string;
  template?: string;
  mimeType: string;
  startedAt: number;
  updatedAt: number;
  chunkCount: number;
};

type ChunkRow = { key: string; draftId: string; index: number; blob: Blob };

const DB_NAME = 'audio-synthese-recordings';
const DB_VERSION = 3;
const STORE = 'recordings';
const DRAFTS = 'drafts';
const CHUNKS = 'chunks';
const ANALYSES = 'analyses';

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(DRAFTS)) db.createObjectStore(DRAFTS, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(CHUNKS)) db.createObjectStore(CHUNKS, { keyPath: 'key' });
      if (!db.objectStoreNames.contains(ANALYSES)) db.createObjectStore(ANALYSES, { keyPath: 'id' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function run<T>(storeName: string, mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = db.transaction(storeName, mode);
      const request = action(transaction.objectStore(storeName));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally {
    db.close();
  }
}

export async function listRecordings(): Promise<StoredRecording[]> {
  const all = await run<StoredRecording[]>(STORE, 'readonly', (store) => store.getAll());
  return all.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function saveRecording(recording: StoredRecording): Promise<void> {
  await run(STORE, 'readwrite', (store) => store.put(recording));
  // Demande au navigateur de ne pas effacer ces données automatiquement.
  try {
    await navigator.storage?.persist?.();
  } catch {
    // sans importance
  }
}

export async function deleteRecording(id: string): Promise<void> {
  await run(STORE, 'readwrite', (store) => store.delete(id));
}

// Modifie le titre (et, si fourni, l'événement ou contexte) d'un enregistrement en attente.
export async function renameRecording(id: string, title: string, context?: string): Promise<void> {
  const current = await run<StoredRecording | undefined>(STORE, 'readonly', (store) => store.get(id));
  if (!current) return;
  await run(STORE, 'readwrite', (store) =>
    store.put({ ...current, title: title.trim() || undefined, context: context === undefined ? current.context : context.trim() || undefined }),
  );
}

export async function setRecordingTemplate(id: string, template: string): Promise<void> {
  const current = await run<StoredRecording | undefined>(STORE, 'readonly', (store) => store.get(id));
  if (!current) return;
  await run(STORE, 'readwrite', (store) => store.put({ ...current, template }));
}

export async function markAnalyzed(id: string): Promise<void> {
  const current = await run<StoredRecording | undefined>(STORE, 'readonly', (store) => store.get(id));
  if (!current) return;
  await run(STORE, 'readwrite', (store) => store.put({ ...current, analyzedAt: new Date().toISOString() }));
}

// ---- Brouillons : sauvegarde de secours pendant l'enregistrement ----

const chunkKey = (draftId: string, index: number) => `${draftId}:${String(index).padStart(6, '0')}`;
const chunkRange = (draftId: string) => IDBKeyRange.bound(`${draftId}:`, `${draftId}:\uffff`);

export async function createDraft(draft: Draft): Promise<void> {
  await run(DRAFTS, 'readwrite', (store) => store.put(draft));
}

// Ajoute un morceau audio et met à jour l'heure de dernière activité du brouillon.
export async function appendChunk(draftId: string, index: number, blob: Blob, title?: string, context?: string): Promise<void> {
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction([CHUNKS, DRAFTS], 'readwrite');
      const row: ChunkRow = { key: chunkKey(draftId, index), draftId, index, blob };
      transaction.objectStore(CHUNKS).put(row);
      const drafts = transaction.objectStore(DRAFTS);
      const lookup = drafts.get(draftId);
      lookup.onsuccess = () => {
        const draft = lookup.result as Draft | undefined;
        if (draft) {
          drafts.put({ ...draft, updatedAt: Date.now(), chunkCount: Math.max(draft.chunkCount, index + 1), title: title?.trim() || undefined, context: context?.trim() || undefined });
        }
      };
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally {
    db.close();
  }
}

export async function deleteDraft(draftId: string): Promise<void> {
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction([CHUNKS, DRAFTS], 'readwrite');
      transaction.objectStore(DRAFTS).delete(draftId);
      transaction.objectStore(CHUNKS).delete(chunkRange(draftId));
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally {
    db.close();
  }
}

// Retrouve les enregistrements interrompus (page fermée, plantage, rechargement) et les ajoute à la liste.
// Un brouillon encore actif dans un autre onglet est ignoré : il est mis à jour toutes les 5 secondes.
export async function recoverStaleDrafts(staleAfterMs = 30_000): Promise<number> {
  const drafts = await run<Draft[]>(DRAFTS, 'readonly', (store) => store.getAll());
  const limit = Date.now() - staleAfterMs;
  let recovered = 0;
  for (const draft of drafts) {
    if (draft.updatedAt > limit) continue;
    const rows = await run<ChunkRow[]>(CHUNKS, 'readonly', (store) => store.getAll(chunkRange(draft.id)));
    if (rows.length === 0) {
      await deleteDraft(draft.id);
      continue;
    }
    rows.sort((a, b) => a.index - b.index);
    const blob = new Blob(rows.map((row) => row.blob), { type: draft.mimeType });
    await saveRecording({
      id: draft.id,
      name: draft.name,
      title: draft.title ? `${draft.title} (récupéré)` : 'Enregistrement récupéré',
      context: draft.context,
      template: draft.template,
      createdAt: new Date(draft.startedAt).toISOString(),
      durationSec: Math.max(1, Math.round((draft.updatedAt - draft.startedAt) / 1000)),
      mimeType: draft.mimeType,
      blob,
    });
    await deleteDraft(draft.id);
    recovered += 1;
  }
  return recovered;
}

// ---- Historique des synthèses (illimité, sur l'appareil) ----

export type AnalysisRecord = {
  id: string;
  fileName: string;
  title?: string;
  context?: string;
  template?: string;
  createdAt: string;
  language: string;
  result: AudioAnalysis;
};

export async function listAnalyses(): Promise<AnalysisRecord[]> {
  const all = await run<AnalysisRecord[]>(ANALYSES, 'readonly', (store) => store.getAll());
  return all.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function putAnalysis(record: AnalysisRecord): Promise<void> {
  await run(ANALYSES, 'readwrite', (store) => store.put(record));
}

export async function removeAnalysis(id: string): Promise<void> {
  await run(ANALYSES, 'readwrite', (store) => store.delete(id));
}

export async function clearAnalyses(): Promise<void> {
  await run(ANALYSES, 'readwrite', (store) => store.clear());
}
