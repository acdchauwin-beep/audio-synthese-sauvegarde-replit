import { GoogleGenAI } from "@google/genai";
import { AnalyzeAudioBody, AnalyzeAudioResponse } from "@workspace/api-zod";
import { Router, type IRouter, type Request, type Response } from "express";
import type { Logger } from "pino";
import multer from "multer";
import { randomUUID } from "node:crypto";
import { unlink } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { tmpdir } from "node:os";
import { logger } from "../lib/logger";
import { enqueueJob, createJob, getJob, updateJob, queueIsFull } from "../lib/jobs";
import { requireAccessCode } from "../middlewares/access";
import { assembleParts, createSession, discardSession, writePart } from "../lib/chunked-upload";

const router: IRouter = Router();
const MAX_AUDIO_BYTES = 500 * 1024 * 1024;
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
const TRANSCRIPTION_MAX_TOKENS = 32768;
const FILE_READY_TIMEOUT_MS = 5 * 60 * 1000;
const LENGTH_RULE = "Adapte la longueur à la durée de l’enregistrement : plus il est long, plus la synthèse est détaillée.";

// Modèles de synthèse : seule la structure du champ detailedSynthesis change.
const synthesisTemplates: Record<string, string[]> = {
  standard: [
    "Le champ detailedSynthesis doit être rédigé en Markdown, sous forme de plan hiérarchique clair, structuré ainsi :",
    "1. Un titre de niveau 1 (# ) qui résume le thème, suivi d’un court paragraphe d’introduction de 2 à 3 phrases.",
    "2. Une ligne --- puis 4 à 8 sections de niveau 2 (## ), chacune séparée de la suivante par une ligne ---.",
    "3. Dans chaque section : des puces (- ) avec des sous-puces imbriquées (indentées de deux espaces). Utilise des listes numérotées et des sous-titres de niveau 3 (### ) quand le contenu s’y prête.",
    "4. Mets en gras (**texte**) les mots-clés et les libellés ; reprends fidèlement les références, noms, chiffres et exemples cités.",
    "5. Termine par une section de recommandations pratiques ou de points à retenir en puces courtes, puis une phrase de conclusion en gras.",
    LENGTH_RULE,
  ],
  reunion: [
    "Le champ detailedSynthesis est un compte rendu de réunion rédigé en Markdown :",
    "1. Un titre de niveau 1 (# ) indiquant l’objet de la réunion, puis 2 à 3 phrases de contexte (date, lieu et participants uniquement s’ils sont cités).",
    "2. Des sections de niveau 2 (## ), séparées par des lignes --- : « Points abordés » (un sous-titre ### par sujet, avec des puces), « Décisions prises », « Points en suspens et questions ouvertes », « Prochaines étapes » (qui fait quoi, pour quand, si c’est précisé).",
    "3. Mets en gras les noms, dates, chiffres et décisions. N’invente ni participant ni échéance.",
    "4. Termine par une phrase de conclusion en gras.",
    LENGTH_RULE,
  ],
  cours: [
    "Le champ detailedSynthesis est une fiche de révision rédigée en Markdown :",
    "1. Un titre de niveau 1 (# ) donnant le sujet du cours, puis un court paragraphe de présentation.",
    "2. Des sections de niveau 2 (## ), séparées par des lignes ---, une par grande partie du cours, avec des puces et des sous-puces. Mets en gras chaque notion ou terme clé et donne sa définition telle qu’elle est expliquée.",
    "3. Reprends fidèlement les exemples, formules, dates et références cités.",
    "4. Termine par une section « À réviser » (puces) puis une section « Questions pour vérifier sa compréhension » (3 à 5 questions numérotées dont la réponse figure dans l’enregistrement).",
    LENGTH_RULE,
  ],
  entretien: [
    "Le champ detailedSynthesis est un compte rendu d’entretien ou de visite rédigé en Markdown :",
    "1. Un titre de niveau 1 (# ) (personne ou lieu rencontré et objet de l’échange), puis 2 à 3 phrases de contexte.",
    "2. Des sections de niveau 2 (## ), séparées par des lignes --- : « Déroulé de l’échange », « Informations et constats clés », « Besoins, attentes ou difficultés exprimés », « Engagements et suites à donner ».",
    "3. Dans chaque section, des puces ; rapporte fidèlement les propos importants, en les attribuant à la bonne personne quand elle est identifiable ; mets en gras les noms, chiffres et dates.",
    "4. Termine par une phrase de conclusion en gras.",
    LENGTH_RULE,
  ],
  court: [
    "Le champ detailedSynthesis est une synthèse express rédigée en Markdown, d’une page au maximum :",
    "1. Un titre de niveau 1 (# ) puis un paragraphe de 3 à 5 phrases.",
    "2. Une seule liste de 5 à 8 puces, avec l’essentiel en gras.",
    "3. Une phrase de conclusion en gras.",
  ],
};

const guestKeyOf = (res: Response): string | undefined => (typeof res.locals.geminiKey === "string" ? res.locals.geminiKey : undefined);

function normalizeTemplate(value: unknown): string {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(synthesisTemplates, value) ? value : "standard";
}

const supportedLanguages = new Set(["auto", "de", "en", "es", "fr", "it", "pt"]);
const mimeByExtension: Record<string, string> = {
  ".aac": "audio/aac",
  ".aif": "audio/aiff",
  ".aiff": "audio/aiff",
  ".flac": "audio/flac",
  ".m4a": "audio/m4a",
  ".mp3": "audio/mp3",
  ".oga": "audio/ogg",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
  ".webm": "audio/webm",
};
const upload = multer({
  storage: multer.diskStorage({
    destination: tmpdir(),
    filename: (_req, _file, callback) => callback(null, `audio-${randomUUID()}`),
  }),
  limits: { fileSize: MAX_AUDIO_BYTES, files: 1, fields: 2, fieldSize: 256 },
  fileFilter: (_req, file, callback) => {
    callback(null, Boolean(mimeByExtension[extname(file.originalname).toLowerCase()]));
  },
});

let client: GoogleGenAI | undefined;

// Clé d'un invité : client créé pour sa demande seulement, jamais gardé. Sinon, clé du serveur.
function getGeminiClient(guestKey?: string): GoogleGenAI | null {
  if (guestKey) return new GoogleGenAI({ apiKey: guestKey, httpOptions: { apiVersion: "v1beta" } });
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return null;
  client ??= new GoogleGenAI({
    apiKey,
    httpOptions: { apiVersion: "v1beta" },
  });
  return client;
}

function isInvalidApiKeyError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { status?: unknown; message?: unknown };
  return (
    candidate.status === 400 &&
    typeof candidate.message === "string" &&
    /API_KEY_INVALID|API key not valid/i.test(candidate.message)
  );
}

function getSafeProviderMessage(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const message = (error as { message?: unknown }).message;
  if (typeof message !== "string") return undefined;
  return message
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, "[redacted]")
    .replace(/([?&](?:key|api_key)=)[^&\s]*/gi, "$1[redacted]")
    .slice(0, 500);
}

// Les gros fichiers audio restent un moment à l'état « PROCESSING » chez Gemini.
// On attend qu'ils soient « ACTIVE » avant de lancer l'analyse.
async function waitForFileReady(gemini: GoogleGenAI, name: string): Promise<void> {
  const deadline = Date.now() + FILE_READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const file = await gemini.files.get({ name });
    const state = String(file.state ?? "ACTIVE");
    if (state === "ACTIVE") return;
    if (state === "FAILED") throw new Error("Gemini file processing failed");
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  throw new Error("Gemini file processing timed out");
}

async function removeTemporaryFile(path: string | undefined): Promise<void> {
  if (!path) return;
  await unlink(path).catch(() => undefined);
}

class AnalysisError extends Error {
  constructor(
    public status: number,
    message: string,
    // vrai quand Gemini a refusé le fichier (erreur 400) : on peut réessayer avec un autre type MIME
    public retryable = false,
  ) {
    super(message);
  }
}

type AnalysisInput = { path: string; originalName: string; language: string; mimeType: string; template: string; apiKey?: string };

// Cœur de l'analyse : envoi à Gemini, transcription, synthèse. Lève AnalysisError avec un message lisible.
async function runPipeline(input: AnalysisInput, log: Logger): Promise<unknown> {
  const { language, mimeType, template } = input;
  const audioFile = { path: input.path, originalname: input.originalName };
  let geminiFileName: string | undefined;
  let providerPhase = "Gemini file upload";
  const gemini = getGeminiClient(input.apiKey);
  if (!gemini) throw new AnalysisError(503, "La clé Gemini n’est pas configurée sur le serveur.");

  try {
    const uploadedFile = await gemini.files.upload({
      file: audioFile.path,
      config: {
        mimeType,
        displayName: basename(audioFile.originalname).slice(0, 120),
      },
    });
    geminiFileName = uploadedFile.name;

    if (!uploadedFile.uri) {
      log.error("Gemini file upload returned no file URI");
      throw new AnalysisError(502, "Gemini n’a pas pu préparer ce fichier audio.");
    }

    providerPhase = "Gemini file processing";
    await waitForFileReady(gemini, uploadedFile.name as string);

    // Étape 1 : transcription seule (texte brut, grande limite de sortie)
    providerPhase = "Gemini transcription";
    const languageInstruction =
      language === "auto"
        ? "Détecte la langue parlée et rédige la transcription dans cette langue."
        : `La langue parlée est ${language}. Rédige la transcription dans cette langue, sans traduire.`;
    const transcriptionResponse = await gemini.models.generateContent({
      model: GEMINI_MODEL,
      contents: [
        {
          role: "user",
          parts: [
            {
              text: [
                "Écoute l’enregistrement joint et transcris tout le contenu parlé de façon fidèle et lisible.",
                languageInstruction,
                "N’invente aucun passage manquant. Réponds uniquement avec la transcription, sans commentaire.",
                "Si le fichier ne contient pas de parole intelligible, réponds exactement : [Aucune parole intelligible]",
              ].join("\n"),
            },
            {
              fileData: {
                fileUri: uploadedFile.uri,
                mimeType: uploadedFile.mimeType || mimeType,
              },
            },
          ],
        },
      ],
      config: { maxOutputTokens: TRANSCRIPTION_MAX_TOKENS },
    });

    let transcription = transcriptionResponse.text?.trim();
    if (!transcription) {
      log.warn("Gemini returned an empty transcription");
      throw new AnalysisError(502, "Aucune analyse n’a pu être générée pour cet enregistrement.");
    }
    const finishReason = String(transcriptionResponse.candidates?.[0]?.finishReason ?? "");
    if (finishReason === "MAX_TOKENS") {
      log.warn("Transcription truncated (MAX_TOKENS)");
      transcription += "\n\n[… transcription tronquée : l’enregistrement est très long …]";
    }

    // Étape 2 : résumé et synthèses à partir du texte (rapide, sans l'audio)
    providerPhase = "Gemini synthesis";
    const synthesisResponse = await gemini.models.generateContent({
      model: GEMINI_MODEL,
      contents: [
        {
          role: "user",
          parts: [
            {
              text: [
                "Voici la transcription d’un enregistrement audio.",
                "Rédige, dans la langue de la transcription : un résumé concis (3 à 5 phrases), 4 à 8 points clés et une synthèse détaillée.",
                ...(synthesisTemplates[template] ?? synthesisTemplates.standard),
                "Le champ actionItems est la liste des actions concrètes à entreprendre : décisions, tâches, engagements, suivis ou conseils à mettre en pratique, évoqués ou clairement recommandés dans l’enregistrement. Rédige chaque action en une phrase courte commençant par un verbe à l’infinitif. N’invente aucune action ; s’il n’y en a pas, renvoie une liste vide.",
                "Reste fidèle au contenu, n’ajoute aucune information absente de la transcription.",
                "Si la transcription indique qu’il n’y a pas de parole intelligible, dis-le clairement dans le résumé.",
                "",
                "TRANSCRIPTION :",
                transcription,
              ].join("\n"),
            },
          ],
        },
      ],
      config: {
        responseMimeType: "application/json",
        responseJsonSchema: {
          type: "object",
          properties: {
            summary: { type: "string" },
            keyPoints: { type: "array", items: { type: "string" } },
            detailedSynthesis: { type: "string" },
            actionItems: { type: "array", items: { type: "string" } },
          },
          required: ["summary", "keyPoints", "detailedSynthesis", "actionItems"],
        },
        maxOutputTokens: 8192,
      },
    });

    if (!synthesisResponse.text) {
      log.warn("Gemini returned an empty synthesis");
      throw new AnalysisError(502, "Aucune analyse n’a pu être générée pour cet enregistrement.");
    }

    let result: unknown;
    try {
      result = { ...JSON.parse(synthesisResponse.text), transcription };
    } catch {
      log.warn("Gemini returned invalid JSON for the synthesis");
      throw new AnalysisError(502, "Le résultat généré est incomplet. Réessayez avec cet enregistrement.");
    }

    return AnalyzeAudioResponse.parse(result);
  } catch (error) {
    if (error instanceof AnalysisError) throw error;
    if (isInvalidApiKeyError(error)) {
      log.warn("Gemini rejected the configured API key");
      throw new AnalysisError(
        503,
        input.apiKey
          ? "Votre clé Gemini n’est pas valide ou n’a plus de quota. Vérifiez-la dans Google AI Studio."
          : "La clé Gemini enregistrée n’est pas valide. Remplacez-la dans les Secrets Replit.",
      );
    }
    const status = error && typeof error === "object" && "status" in error ? error.status : undefined;
    log.error({ providerStatus: status, providerPhase, providerMessage: getSafeProviderMessage(error) }, "Audio analysis failed");
    const code = typeof status === "number" ? ` (erreur Gemini ${status})` : "";
    throw new AnalysisError(502, `La transcription a échoué${code}. Vérifiez le format et la durée du fichier, puis réessayez.`, status === 400);
  } finally {
    if (geminiFileName) {
      await gemini.files.delete({ name: geminiFileName }).catch(() => undefined);
    }
  }
}

// Certains formats (m4a) sont reconnus sous plusieurs types MIME : si Gemini refuse le fichier, on essaie le suivant.
const alternativeMimes: Record<string, string[]> = { ".m4a": ["audio/mp4"] };

async function performAnalysis(input: AnalysisInput, log: Logger): Promise<unknown> {
  const candidates = [input.mimeType, ...(alternativeMimes[extname(input.originalName).toLowerCase()] ?? [])];
  for (let index = 0; index < candidates.length; index += 1) {
    try {
      return await runPipeline({ ...input, mimeType: candidates[index] }, log);
    } catch (error) {
      const canRetry = error instanceof AnalysisError && error.retryable && index < candidates.length - 1;
      if (!canRetry) throw error;
      log.warn({ triedMimeType: candidates[index] }, "Gemini refused the file, retrying with another MIME type");
    }
  }
  throw new AnalysisError(502, "La transcription a échoué. Réessayez.");
}

// Vérifie la requête reçue (fichier + langue). Renvoie les données ou répond directement avec l'erreur.
function validateUpload(req: Request, res: Response): AnalysisInput | null {
  const audioFile = req.file;
  if (!audioFile) {
    res.status(400).json({ error: "Choisissez un fichier audio MP3, WAV, M4A, AAC, OGG, FLAC ou WebM." });
    return null;
  }
  const parsed = AnalyzeAudioBody.omit({ audio: true }).safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: "La langue sélectionnée est invalide." });
    return null;
  }
  const language = parsed.data.language || "auto";
  if (!supportedLanguages.has(language)) {
    res.status(400).json({ error: "La langue sélectionnée n’est pas prise en charge." });
    return null;
  }
  if (audioFile.size === 0) {
    res.status(400).json({ error: "Le fichier audio est vide." });
    return null;
  }
  const mimeType = mimeByExtension[extname(audioFile.originalname).toLowerCase()];
  if (!mimeType) {
    res.status(400).json({ error: "Format non pris en charge. Utilisez un fichier MP3, WAV, M4A, AAC, OGG, FLAC ou WebM." });
    return null;
  }
  const template = normalizeTemplate((req.body as { template?: unknown } | undefined)?.template);
  return { path: audioFile.path, originalName: audioFile.originalname, language, mimeType, template, apiKey: guestKeyOf(res) };
}

// Ancienne route : analyse en une seule requête (conservée, protégée par le code d'accès).
async function analyzeAudio(req: Request, res: Response): Promise<void> {
  const input = validateUpload(req, res);
  if (!input) {
    await removeTemporaryFile(req.file?.path);
    return;
  }
  try {
    res.json(await performAnalysis(input, req.log));
  } catch (error) {
    const status = error instanceof AnalysisError ? error.status : 502;
    const message = error instanceof AnalysisError ? error.message : "La transcription a échoué.";
    res.status(status).json({ error: message });
  } finally {
    await removeTemporaryFile(input.path);
  }
}

// Nouvelle route : l'analyse démarre en arrière-plan, le navigateur interroge ensuite son avancement.
async function startAnalysisJob(req: Request, res: Response): Promise<void> {
  const input = validateUpload(req, res);
  if (!input) {
    await removeTemporaryFile(req.file?.path);
    return;
  }
  if (queueIsFull()) {
    await removeTemporaryFile(input.path);
    res.status(429).json({ error: "Plusieurs analyses sont déjà en cours. Réessayez dans quelques minutes." });
    return;
  }
  launchJob(input, res);
}

// Met l'analyse en file d'attente et répond tout de suite avec l'identifiant du suivi.
function launchJob(input: AnalysisInput, res: Response): void {
  const job = createJob(input.originalName);
  const log = logger.child({ jobId: job.id });
  enqueueJob(async () => {
    updateJob(job.id, { status: "running" });
    try {
      const result = await performAnalysis(input, log);
      updateJob(job.id, { status: "done", result });
    } catch (error) {
      const message = error instanceof AnalysisError ? error.message : "La transcription a échoué. Réessayez.";
      updateJob(job.id, { status: "error", error: message });
    } finally {
      await removeTemporaryFile(input.path);
    }
  });
  res.status(202).json({ jobId: job.id });
}

// ---- Envoi d'un gros fichier par morceaux (limite de 32 Mo par requête chez Replit) ----

function startUpload(_req: Request, res: Response): void {
  const session = createSession();
  if (!session.ok) {
    res.status(session.status).json({ error: session.error });
    return;
  }
  res.status(201).json({ uploadId: session.id });
}

async function uploadPart(req: Request, res: Response): Promise<void> {
  const result = await writePart(String(req.params.id), Number.parseInt(String(req.params.index), 10), req);
  if (!result.ok) {
    res.status(result.status).json({ error: result.error });
    return;
  }
  res.json({ ok: true });
}

async function finishUpload(req: Request, res: Response): Promise<void> {
  const id = String(req.params.id);
  const name = basename(String(req.query.name ?? "")).slice(0, 200);
  const language = String(req.query.language ?? "") || "auto";
  const count = Number.parseInt(String(req.query.count ?? ""), 10);
  const mimeType = mimeByExtension[extname(name).toLowerCase()];

  if (!mimeType) {
    await discardSession(id);
    res.status(400).json({ error: "Format non pris en charge. Utilisez un fichier MP3, WAV, M4A, AAC, OGG, FLAC ou WebM." });
    return;
  }
  if (!supportedLanguages.has(language)) {
    await discardSession(id);
    res.status(400).json({ error: "La langue sélectionnée n’est pas prise en charge." });
    return;
  }
  if (queueIsFull()) {
    await discardSession(id);
    res.status(429).json({ error: "Plusieurs analyses sont déjà en cours. Réessayez dans quelques minutes." });
    return;
  }
  const assembled = await assembleParts(id, count);
  if (!assembled.ok) {
    res.status(assembled.status).json({ error: assembled.error });
    return;
  }
  if (assembled.size === 0) {
    await removeTemporaryFile(assembled.path);
    res.status(400).json({ error: "Le fichier audio est vide." });
    return;
  }
  launchJob({ path: assembled.path, originalName: name, language, mimeType, template: normalizeTemplate(req.query.template), apiKey: guestKeyOf(res) }, res);
}

function getAnalysisJob(req: Request, res: Response): void {
  const job = getJob(String(req.params.id));
  if (!job) {
    res.status(404).json({ error: "Analyse introuvable (le serveur a peut-être redémarré)." });
    return;
  }
  res.json({ status: job.status, error: job.error, result: job.status === "done" ? job.result : undefined });
}

function handleUpload(req: Request, res: Response, next: (error?: unknown) => void) {
  upload.single("audio")(req, res, (error) => {
    if (!error) {
      next();
      return;
    }
    if (error instanceof multer.MulterError && error.code === "LIMIT_FILE_SIZE") {
      res.status(413).json({ error: "Le fichier audio ne peut pas dépasser 500 Mo." });
      return;
    }
    if (error instanceof multer.MulterError) {
      res.status(400).json({ error: "Le formulaire doit contenir un seul fichier audio." });
      return;
    }
    next(error);
  });
}

// Le code d'accès est vérifié AVANT de recevoir le fichier.
router.post("/audio-analysis", requireAccessCode, handleUpload, analyzeAudio);
router.post("/audio-jobs", requireAccessCode, handleUpload, startAnalysisJob);
router.get("/audio-jobs/:id", requireAccessCode, getAnalysisJob);
router.post("/uploads", requireAccessCode, startUpload);
router.put("/uploads/:id/:index", requireAccessCode, uploadPart);
router.post("/uploads/:id/complete", requireAccessCode, finishUpload);

export default router;
