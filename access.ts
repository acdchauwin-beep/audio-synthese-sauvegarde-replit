import { createHash, timingSafeEqual } from "node:crypto";
import type { NextFunction, Request, Response } from "express";

// Deux façons d'entrer :
//  - le code d'accès du propriétaire (secret ACCESS_CODE), qui utilise la clé Gemini du serveur ;
//  - la clé Gemini personnelle d'un invité (en-tête « x-gemini-key »), utilisée seulement pour sa propre demande.
// L'invité n'a jamais accès à la clé du propriétaire. Le secret GUEST_KEYS=off désactive le mode invité.

const MAX_FAILURES = 10;
const WINDOW_MS = 15 * 60 * 1000;
const failures = new Map<string, { count: number; resetAt: number }>();
const GEMINI_KEY_FORMAT = /^[A-Za-z0-9_-]{20,200}$/;

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

function readHeader(req: Request, name: string): string {
  const raw = req.header(name) ?? "";
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function isBlocked(key: string, now: number): boolean {
  const entry = failures.get(key);
  return Boolean(entry && entry.resetAt > now && entry.count >= MAX_FAILURES);
}

export function noteFailure(req: Request): void {
  const key = req.ip ?? "inconnu";
  const now = Date.now();
  const entry = failures.get(key);
  const current = entry && entry.resetAt > now ? entry : { count: 0, resetAt: now + WINDOW_MS };
  current.count += 1;
  failures.set(key, current);
}

export const guestKeysAllowed = () => process.env.GUEST_KEYS !== "off";

export function requireAccessCode(req: Request, res: Response, next: NextFunction): void {
  const key = req.ip ?? "inconnu";
  if (isBlocked(key, Date.now())) {
    res.status(429).json({ error: "Trop de tentatives. Réessayez dans quelques minutes." });
    return;
  }

  const providedCode = readHeader(req, "x-access-code");
  const providedKey = req.header("x-gemini-key")?.trim() ?? "";
  const expected = process.env.ACCESS_CODE;

  // 1) Propriétaire : code d'accès
  if (providedCode && expected && timingSafeEqual(digest(providedCode), digest(expected))) {
    failures.delete(key);
    next();
    return;
  }

  // 2) Invité : sa propre clé Gemini
  if (providedKey && !providedCode) {
    if (!guestKeysAllowed()) {
      res.status(403).json({ error: "Cette application n’accepte pas les clés personnelles." });
      return;
    }
    if (GEMINI_KEY_FORMAT.test(providedKey)) {
      res.locals.geminiKey = providedKey;
      next();
      return;
    }
    noteFailure(req);
    res.status(401).json({ error: "Cette clé Gemini n’a pas un format valide." });
    return;
  }

  if (!providedCode && !providedKey) {
    res.status(401).json({ error: "Code d’accès ou clé Gemini requis." });
    return;
  }
  if (!expected) {
    res.status(503).json({ error: "Le code d’accès n’est pas configuré sur le serveur. Ajoutez le secret ACCESS_CODE dans les Secrets Replit." });
    return;
  }
  noteFailure(req);
  res.status(401).json({ error: "Code d’accès incorrect." });
}
