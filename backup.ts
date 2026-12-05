import type { AnalysisRecord } from '@/lib/recordings-db';

// Sauvegarde de l'historique dans un fichier .json (à garder, ou à restaurer sur un autre appareil).

const APP_ID = 'audio-synthese';

export function buildBackup(analyses: AnalysisRecord[]): string {
  return JSON.stringify({ app: APP_ID, version: 1, exportedAt: new Date().toISOString(), analyses }, null, 1);
}

export const backupFileName = () => `audio-synthese-sauvegarde-${new Date().toISOString().slice(0, 10)}.json`;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown) => (typeof value === 'string' ? value : undefined);
const textList = (value: unknown) => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : undefined);

function toRecord(value: unknown): AnalysisRecord | null {
  if (!isObject(value) || !isObject(value.result)) return null;
  const { id, fileName, createdAt } = { id: text(value.id), fileName: text(value.fileName), createdAt: text(value.createdAt) };
  const { transcription, summary, detailedSynthesis } = {
    transcription: text(value.result.transcription),
    summary: text(value.result.summary),
    detailedSynthesis: text(value.result.detailedSynthesis),
  };
  const keyPoints = textList(value.result.keyPoints);
  if (!id || !fileName || !createdAt || Number.isNaN(Date.parse(createdAt))) return null;
  if (transcription === undefined || summary === undefined || detailedSynthesis === undefined || !keyPoints) return null;
  return {
    id,
    fileName,
    title: text(value.title)?.trim() || undefined,
    context: text(value.context)?.trim() || undefined,
    template: text(value.template),
    createdAt,
    language: text(value.language) ?? '',
    result: { transcription, summary, keyPoints, detailedSynthesis, actionItems: textList(value.result.actionItems) },
  };
}

export type BackupParse = { ok: true; analyses: AnalysisRecord[]; skipped: number } | { ok: false; error: string };

export function parseBackup(content: string): BackupParse {
  let data: unknown;
  try {
    data = JSON.parse(content);
  } catch {
    return { ok: false, error: 'Ce fichier n’est pas une sauvegarde valide.' };
  }
  if (!isObject(data) || data.app !== APP_ID || !Array.isArray(data.analyses)) {
    return { ok: false, error: 'Ce fichier n’est pas une sauvegarde d’Audio Synthèse.' };
  }
  const analyses = data.analyses.map(toRecord).filter((record): record is AnalysisRecord => record !== null);
  return { ok: true, analyses, skipped: data.analyses.length - analyses.length };
}
