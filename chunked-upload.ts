import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

// Envoi d'un gros fichier par morceaux (Replit refuse les requêtes de plus de 32 Mo).
// Chaque morceau est écrit dans son propre fichier, puis les morceaux sont assemblés à la fin.

export const MAX_PART_BYTES = 16 * 1024 * 1024;
export const MAX_PARTS = 80;
const MAX_TOTAL_BYTES = 500 * 1024 * 1024;
const MAX_SESSIONS = 5;
const SESSION_IDLE_MS = 15 * 60 * 1000;

type Session = { id: string; basePath: string; parts: Map<number, number>; lastActivity: number };
export type Failure = { ok: false; status: number; error: string };

const sessions = new Map<string, Session>();

const partPath = (session: Session, index: number) => `${session.basePath}.part${index}`;
const NOT_FOUND: Failure = { ok: false, status: 404, error: "Envoi introuvable ou expiré. Recommencez l’envoi du fichier." };

async function removeFile(path: string): Promise<void> {
  await unlink(path).catch(() => undefined);
}

async function removeSessionFiles(session: Session): Promise<void> {
  await Promise.all([...session.parts.keys()].map((index) => removeFile(partPath(session, index))));
}

export function createSession(): { ok: true; id: string } | Failure {
  if (sessions.size >= MAX_SESSIONS) {
    return { ok: false, status: 429, error: "Plusieurs envois sont déjà en cours. Réessayez dans quelques minutes." };
  }
  const id = randomUUID();
  sessions.set(id, { id, basePath: join(tmpdir(), `audio-upload-${id}`), parts: new Map(), lastActivity: Date.now() });
  return { ok: true, id };
}

export async function discardSession(id: string): Promise<void> {
  const session = sessions.get(id);
  if (!session) return;
  sessions.delete(id);
  await removeSessionFiles(session);
}

export async function writePart(id: string, index: number, source: Readable): Promise<{ ok: true; received: number } | Failure> {
  const session = sessions.get(id);
  if (!session || !Number.isInteger(index) || index < 0 || index >= MAX_PARTS) return NOT_FOUND;

  session.lastActivity = Date.now();
  const path = partPath(session, index);
  let received = 0;
  let tooLarge = false;
  const limiter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      received += chunk.length;
      if (received > MAX_PART_BYTES) {
        tooLarge = true;
        callback(new Error("part too large"));
      } else {
        callback(null, chunk);
      }
    },
  });

  try {
    await pipeline(source, limiter, createWriteStream(path));
  } catch {
    await removeFile(path);
    session.parts.delete(index);
    if (tooLarge) return { ok: false, status: 413, error: "Ce morceau de fichier est trop volumineux." };
    return { ok: false, status: 400, error: "L’envoi d’un morceau a été interrompu. Réessayez." };
  }

  session.parts.set(index, received);
  session.lastActivity = Date.now();
  const total = [...session.parts.values()].reduce((sum, size) => sum + size, 0);
  if (total > MAX_TOTAL_BYTES) {
    await discardSession(id);
    return { ok: false, status: 413, error: "Le fichier audio ne peut pas dépasser 500 Mo." };
  }
  return { ok: true, received };
}

// Assemble les morceaux 0..count-1 en un seul fichier et clôt la session.
export async function assembleParts(id: string, count: number): Promise<{ ok: true; path: string; size: number } | Failure> {
  const session = sessions.get(id);
  if (!session) return NOT_FOUND;

  const complete =
    Number.isInteger(count) && count >= 1 && count <= MAX_PARTS && session.parts.size === count &&
    Array.from({ length: count }, (_, index) => session.parts.has(index)).every(Boolean);
  if (!complete) {
    await discardSession(id);
    return { ok: false, status: 400, error: "L’envoi du fichier est incomplet. Recommencez." };
  }

  sessions.delete(id);
  const finalPath = `${session.basePath}.final`;
  const size = [...session.parts.values()].reduce((sum, value) => sum + value, 0);
  try {
    const output = createWriteStream(finalPath);
    const finished = new Promise<void>((resolve, reject) => {
      output.once("finish", resolve);
      output.once("error", reject);
    });
    for (let index = 0; index < count; index += 1) {
      await new Promise<void>((resolve, reject) => {
        const input = createReadStream(partPath(session, index));
        input.once("error", reject);
        output.once("error", reject);
        input.once("end", resolve);
        input.pipe(output, { end: false });
      });
    }
    output.end();
    await finished;
  } catch {
    await removeFile(finalPath);
    await removeSessionFiles(session);
    return { ok: false, status: 500, error: "Le fichier n’a pas pu être assemblé. Réessayez." };
  }
  await removeSessionFiles(session);
  return { ok: true, path: finalPath, size };
}

// Nettoyage des envois abandonnés (15 minutes sans activité).
const cleanup = setInterval(() => {
  const limit = Date.now() - SESSION_IDLE_MS;
  for (const session of sessions.values()) {
    if (session.lastActivity < limit) void discardSession(session.id);
  }
}, 5 * 60 * 1000);
cleanup.unref();
