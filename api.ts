import type { AudioAnalysis } from '@workspace/api-client-react';

// Appels au serveur avec le code d'accès, et suivi des analyses en arrière-plan.

const CODE_KEY = 'audio-synthese-access-code';
const GEMINI_KEY_KEY = 'audio-synthese-gemini-key';
export const AUTH_REQUIRED_EVENT = 'audio-synthese-auth-required';

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export function getStoredCode(): string {
  try {
    return localStorage.getItem(CODE_KEY) ?? '';
  } catch {
    return '';
  }
}

export function getStoredGeminiKey(): string {
  try {
    return localStorage.getItem(GEMINI_KEY_KEY) ?? '';
  } catch {
    return '';
  }
}

export type AuthKind = 'code' | 'key';

// Code d'accès du propriétaire OU clé Gemini personnelle d'un invité : un seul des deux est gardé sur l'appareil.
export function storeCredentials(kind: AuthKind, value: string) {
  try {
    localStorage.setItem(kind === 'code' ? CODE_KEY : GEMINI_KEY_KEY, value);
    localStorage.removeItem(kind === 'code' ? GEMINI_KEY_KEY : CODE_KEY);
  } catch {
    // sans importance
  }
}

export function clearCode() {
  try {
    localStorage.removeItem(CODE_KEY);
    localStorage.removeItem(GEMINI_KEY_KEY);
  } catch {
    // sans importance
  }
}

export const hasCredentials = () => Boolean(getStoredCode() || getStoredGeminiKey());
export const getAuthKind = (): AuthKind | null => (getStoredGeminiKey() ? 'key' : getStoredCode() ? 'code' : null);

export function signOut() {
  clearCode();
  window.dispatchEvent(new Event(AUTH_REQUIRED_EVENT));
}

function authHeaders(kind: AuthKind, value: string): Record<string, string> {
  return kind === 'key' ? { 'x-gemini-key': value } : { 'x-access-code': encodeURIComponent(value) };
}

function storedHeaders(): Record<string, string> {
  const key = getStoredGeminiKey();
  if (key) return authHeaders('key', key);
  return authHeaders('code', getStoredCode());
}

async function readError(response: Response): Promise<ApiError> {
  let message = '';
  try {
    const data = (await response.json()) as { error?: unknown };
    if (typeof data.error === 'string') message = data.error;
  } catch {
    // réponse sans détail (page d'erreur du serveur ou du proxy)
  }
  if (!message) {
    const hint =
      response.status === 413
        ? ' Le fichier est trop volumineux pour être envoyé.'
        : response.status === 502 || response.status === 503 || response.status === 504
          ? ' Le serveur n’a pas répondu à temps (fichier lourd ou connexion lente ?).'
          : '';
    message = `Une erreur est survenue (code ${response.status}).${hint} Réessayez.`;
  }
  return new ApiError(response.status, message);
}

async function apiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const response = await fetch(path, {
    ...init,
    headers: { ...(init.headers ?? {}), ...storedHeaders() },
  });
  if (response.status === 401) {
    clearCode();
    window.dispatchEvent(new Event(AUTH_REQUIRED_EVENT));
  }
  return response;
}

export type CodeCheck = { ok: true } | { ok: false; message: string };

export async function checkCredentials(kind: AuthKind, value: string): Promise<CodeCheck> {
  try {
    const response = await fetch('/api/auth/check', { headers: authHeaders(kind, value) });
    if (response.ok) return { ok: true };
    const error = await readError(response);
    return { ok: false, message: error.message };
  } catch {
    return { ok: false, message: 'Impossible de joindre le serveur. Vérifiez votre connexion.' };
  }
}

// Replit refuse les requêtes de plus de 32 Mo : au-delà de 24 Mo, le fichier part par morceaux de 8 Mo.
const SINGLE_UPLOAD_MAX_BYTES = 24 * 1024 * 1024;
const CHUNK_BYTES = 8 * 1024 * 1024;

async function readJobId(response: Response): Promise<string> {
  if (!response.ok) throw await readError(response);
  const data = (await response.json()) as { jobId?: unknown };
  if (typeof data.jobId !== 'string') throw new ApiError(502, 'Réponse inattendue du serveur.');
  return data.jobId;
}

async function sendPart(uploadId: string, index: number, part: Blob): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await apiFetch(`/api/uploads/${encodeURIComponent(uploadId)}/${index}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/octet-stream' },
        body: part,
      });
      if (response.ok) return;
      const error = await readError(response);
      if (error.status < 500) throw error;
      lastError = error;
    } catch (error) {
      if (error instanceof ApiError && error.status < 500) throw error;
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
  }
  throw lastError instanceof ApiError
    ? lastError
    : new ApiError(0, 'L’envoi du fichier a été interrompu. Vérifiez votre connexion puis réessayez.');
}

async function startChunkedJob(file: File, language: string, onProgress?: (percent: number) => void, template?: string): Promise<string> {
  const init = await apiFetch('/api/uploads', { method: 'POST' });
  if (!init.ok) throw await readError(init);
  const { uploadId } = (await init.json()) as { uploadId?: unknown };
  if (typeof uploadId !== 'string') throw new ApiError(502, 'Réponse inattendue du serveur.');

  const count = Math.ceil(file.size / CHUNK_BYTES);
  onProgress?.(0);
  for (let index = 0; index < count; index += 1) {
    await sendPart(uploadId, index, file.slice(index * CHUNK_BYTES, Math.min(file.size, (index + 1) * CHUNK_BYTES)));
    onProgress?.(Math.round(((index + 1) / count) * 100));
  }

  const query = new URLSearchParams({ name: file.name, count: String(count) });
  if (language) query.set('language', language);
  if (template) query.set('template', template);
  return readJobId(await apiFetch(`/api/uploads/${encodeURIComponent(uploadId)}/complete?${query.toString()}`, { method: 'POST' }));
}

export async function startAnalysisJob(file: File, language: string, onProgress?: (percent: number) => void, template?: string): Promise<string> {
  if (file.size > SINGLE_UPLOAD_MAX_BYTES) return startChunkedJob(file, language, onProgress, template);
  const form = new FormData();
  form.append('audio', file, file.name);
  if (language) form.append('language', language);
  if (template) form.append('template', template);
  return readJobId(await apiFetch('/api/audio-jobs', { method: 'POST', body: form }));
}

export type JobSnapshot = { status: 'queued' | 'running' | 'done' | 'error'; error?: string; result?: AudioAnalysis };

export async function fetchJob(jobId: string): Promise<JobSnapshot> {
  const response = await apiFetch(`/api/audio-jobs/${encodeURIComponent(jobId)}`);
  if (!response.ok) throw await readError(response);
  return (await response.json()) as JobSnapshot;
}
