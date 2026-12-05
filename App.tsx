import { type DragEvent, type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { getHealthCheckQueryKey, useHealthCheck, type AudioAnalysis } from '@workspace/api-client-react';
import { AccessGate } from '@/components/access-gate';
import { ApiError, fetchJob, signOut, startAnalysisJob } from '@/lib/api';
import { backupFileName, buildBackup, parseBackup } from '@/lib/backup';
import { ErrorBoundary } from '@/components/error-boundary';
import { Toaster } from '@/components/ui/toaster';
import { TooltipProvider } from '@/components/ui/tooltip';
import NotFound from '@/pages/not-found';
import {
  ArrowDownToLine,
  ArrowLeft,
  AudioLines,
  Check,
  CheckCircle2,
  Clock3,
  FileAudio2,
  FileText,
  Headphones,
  Languages,
  LoaderCircle,
  ListChecks,
  LockKeyhole,
  LogOut,
  Mic2,
  Search,
  Tag,
  PanelRightClose,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { Route, Switch, useLocation, Router as WouterRouter } from 'wouter';
import { RecorderPanel } from '@/components/recorder-panel';
import { MarkdownView } from '@/components/markdown-view';
import { clearAnalyses, listAnalyses, markAnalyzed, putAnalysis, removeAnalysis, type AnalysisRecord } from '@/lib/recordings-db';
import { downloadPdf, downloadWord, fileBaseName } from '@/lib/export-document';
import { TEMPLATES, loadTemplate, saveTemplate, templateLabel } from '@/lib/templates';

const queryClient = new QueryClient();
const STORAGE_KEY = 'audio-synthese-recent-v1';
const MAX_AUDIO_BYTES = 500 * 1024 * 1024;
const MIME_BY_EXTENSION: Record<string, string> = {
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/m4a',
  aac: 'audio/aac',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  webm: 'audio/webm',
  flac: 'audio/flac',
  aiff: 'audio/aiff',
  aif: 'audio/aiff',
};

type SavedAnalysis = AnalysisRecord;
const NO_CONTEXT = '__none__';

type ResultTab = 'summary' | 'points' | 'actions' | 'transcription' | 'synthesis';

const tabs: { id: ResultTab; label: string; icon: typeof FileText }[] = [
  { id: 'summary', label: 'En bref', icon: Sparkles },
  { id: 'points', label: 'À retenir', icon: CheckCircle2 },
  { id: 'actions', label: 'Actions', icon: ListChecks },
  { id: 'transcription', label: 'Transcription', icon: AudioLines },
  { id: 'synthesis', label: 'Synthèse détaillée', icon: FileText },
];

// Ancien historique (12 analyses dans le navigateur) : repris une fois dans la nouvelle base, puis supprimé.
function readLegacyAnalyses(): SavedAnalysis[] {
  try {
    const value = localStorage.getItem(STORAGE_KEY);
    return value ? (JSON.parse(value) as SavedAnalysis[]) : [];
  } catch {
    return [];
  }
}

function formatBytes(bytes: number) {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} Ko`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} Mo`;
}

function getAudioMimeType(file: File) {
  const extension = file.name.split('.').pop()?.toLowerCase() ?? '';
  return MIME_BY_EXTENSION[extension] ?? '';
}

type PendingJob = { jobId: string; fileName: string; title?: string; context?: string; template?: string; recordId?: string; language: string; startedAt: number };
const PENDING_KEY = 'audio-synthese-pending-job';
const JOB_GIVE_UP_MS = 90 * 60 * 1000;

function readPendingJob(): PendingJob | null {
  try {
    const value = localStorage.getItem(PENDING_KEY);
    return value ? (JSON.parse(value) as PendingJob) : null;
  } catch {
    return null;
  }
}

function writePendingJob(job: PendingJob | null) {
  try {
    if (job) localStorage.setItem(PENDING_KEY, JSON.stringify(job));
    else localStorage.removeItem(PENDING_KEY);
  } catch {
    // sans importance
  }
}

function getAnalysisErrorMessage(error: unknown) {
  if (error instanceof ApiError) return error.message;
  return 'Nous n’avons pas pu analyser cet enregistrement. Vérifiez votre connexion puis réessayez.';
}

function formatDate(value: string) {
  return new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date(value));
}

function displayName(record: { title?: string; fileName: string }) {
  return record.title?.trim() || record.fileName;
}

// Remplace le titre généré par Gemini par le titre saisi par l'utilisateur.
function withTitle(markdown: string, title?: string) {
  const clean = title?.trim();
  if (!clean) return markdown;
  return `# ${clean}\n${markdown.replace(/^\s*#\s+.*\n?/, '')}`;
}

function resultAsText(result: AudioAnalysis, fileName: string, title?: string, context?: string) {
  return [
    `AUDIO SYNTHÈSE — ${fileName}`,
    ...(context?.trim() ? [`Contexte : ${context.trim()}`] : []),
    '',
    'EN BREF',
    result.summary,
    '',
    'À RETENIR',
    ...result.keyPoints.map((point) => `• ${point}`),
    '',
    ...(result.actionItems?.length ? ['ACTIONS À ENTREPRENDRE', ...result.actionItems.map((action) => `☐ ${action}`), ''] : []),
    'SYNTHÈSE DÉTAILLÉE',
    withTitle(result.detailedSynthesis, title),
    '',
    'TRANSCRIPTION',
    result.transcription,
  ].join('\n');
}

function Home() {
  const [file, setFile] = useState<File | null>(null);
  const [language, setLanguage] = useState('');
  const [dragging, setDragging] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [saved, setSaved] = useState<SavedAnalysis[]>([]);
  const [uploadTitle, setUploadTitle] = useState('');
  const [uploadContext, setUploadContext] = useState('');
  const [uploadTemplate, setUploadTemplate] = useState(loadTemplate);
  const [historyQuery, setHistoryQuery] = useState('');
  const [historyContext, setHistoryContext] = useState('');
  const [activeAnalysis, setActiveAnalysis] = useState<SavedAnalysis | null>(null);
  const [activeTab, setActiveTab] = useState<ResultTab>('summary');
  const [message, setMessage] = useState('');
  const [progressStep, setProgressStep] = useState(0);
  const [analyzingId, setAnalyzingId] = useState<string | null>(() => readPendingJob()?.recordId ?? null);
  const [uploadPercent, setUploadPercent] = useState<number | null>(null);
  const [recordingsVersion, setRecordingsVersion] = useState(0);
  const lastRunRef = useRef<{ file: File; recordId?: string; title?: string; context?: string; template?: string } | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [pendingJob, setPendingJob] = useState<PendingJob | null>(readPendingJob);
  const [job, setJob] = useState<{ phase: 'idle' | 'running' | 'error'; message?: string }>(() =>
    readPendingJob() ? { phase: 'running' } : { phase: 'idle' },
  );
  const isAnalyzing = job.phase === 'running';
  const health = useHealthCheck({ query: { queryKey: getHealthCheckQueryKey(), staleTime: 60_000, retry: 1 } });

  useEffect(() => {
    if (!isAnalyzing) {
      setProgressStep(0);
      return;
    }
    const timer = window.setInterval(() => setProgressStep((step) => Math.min(step + 1, 2)), 2400);
    return () => window.clearInterval(timer);
  }, [isAnalyzing]);

  useEffect(() => {
    if (!message) return;
    const timer = window.setTimeout(() => setMessage(''), 2800);
    return () => window.clearTimeout(timer);
  }, [message]);

  const refreshSaved = async () => {
    try {
      setSaved(await listAnalyses());
    } catch {
      setMessage('Impossible de lire l’historique sauvegardé sur cet appareil.');
    }
  };

  // Au démarrage : reprend l'ancien historique du navigateur (une seule fois), puis charge la liste.
  useEffect(() => {
    void (async () => {
      try {
        const legacy = readLegacyAnalyses();
        for (const record of legacy) await putAnalysis(record);
        if (legacy.length) localStorage.removeItem(STORAGE_KEY);
      } catch {
        // la reprise sera retentée au prochain chargement
      }
      await refreshSaved();
    })();
  }, []);

  const chooseFile = (candidate?: File) => {
    if (!candidate) return;
    if (candidate.size > MAX_AUDIO_BYTES) {
      setMessage('Le fichier doit faire 500 Mo ou moins.');
      return;
    }
    if (!getAudioMimeType(candidate)) {
      setMessage('Choisissez un fichier audio pour commencer.');
      return;
    }
    setMessage('');
    setFile(candidate);
    setActiveAnalysis(null);
    if (job.phase === 'error') setJob({ phase: 'idle' });
  };

  const finishSuccess = (pending: PendingJob, result: AudioAnalysis) => {
    const record: SavedAnalysis = {
      id: `${Date.now()}-${pending.fileName}`,
      fileName: pending.fileName,
      title: pending.title?.trim() || undefined,
      context: pending.context?.trim() || undefined,
      template: pending.template,
      createdAt: new Date().toISOString(),
      language: pending.language,
      result,
    };
    void (async () => {
      try {
        const previous = (await listAnalyses()).filter((item) => item.fileName === pending.fileName);
        await putAnalysis(record);
        await Promise.all(previous.map((item) => removeAnalysis(item.id)));
      } catch {
        setMessage('Cette analyse n’a pas pu être sauvegardée dans l’historique.');
      }
      await refreshSaved();
    })();
    writePendingJob(null);
    setPendingJob(null);
    setJob({ phase: 'idle' });
    setAnalyzingId(null);
    setActiveAnalysis(record);
    setActiveTab('summary');
    setMessage('Votre synthèse est prête.');
    if (pending.recordId) {
      void markAnalyzed(pending.recordId).then(() => setRecordingsVersion((version) => version + 1)).catch(() => undefined);
    }
    window.setTimeout(() => document.querySelector('[data-testid="result-analysis"]')?.scrollIntoView({ behavior: 'smooth' }), 150);
  };

  const finishError = (text: string) => {
    writePendingJob(null);
    setPendingJob(null);
    setAnalyzingId(null);
    setJob({ phase: 'error', message: text });
  };

  // Suivi de l'analyse en arrière-plan : on interroge le serveur toutes les 3 secondes.
  useEffect(() => {
    if (!pendingJob) return;
    let cancelled = false;
    let timer: number | undefined;
    const tick = async () => {
      if (Date.now() - pendingJob.startedAt > JOB_GIVE_UP_MS) {
        finishError('L’analyse prend trop de temps. Relancez-la depuis votre enregistrement.');
        return;
      }
      try {
        const snapshot = await fetchJob(pendingJob.jobId);
        if (cancelled) return;
        if (snapshot.status === 'done' && snapshot.result) {
          finishSuccess(pendingJob, snapshot.result);
        } else if (snapshot.status === 'error') {
          finishError(snapshot.error || 'L’analyse a échoué. Réessayez.');
        } else {
          timer = window.setTimeout(() => void tick(), 3000);
        }
      } catch (error) {
        if (cancelled) return;
        if (error instanceof ApiError && error.status === 404) {
          finishError('L’analyse a été interrompue (le serveur a redémarré). Votre enregistrement est conservé : relancez l’analyse.');
        } else if (error instanceof ApiError && error.status === 401) {
          // l'écran du code d'accès prend le relais ; le suivi reprendra après la saisie
        } else {
          timer = window.setTimeout(() => void tick(), 5000);
        }
      }
    };
    void tick();
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [pendingJob?.jobId]);

  const runAnalysis = (target: File, recordId?: string, title?: string, context?: string, template?: string) => {
    if (isAnalyzing) return;
    lastRunRef.current = { file: target, recordId, title, context, template };
    setMessage('');
    setActiveAnalysis(null);
    setAnalyzingId(recordId ?? null);
    setJob({ phase: 'running' });
    setUploadPercent(null);
    startAnalysisJob(target, language, setUploadPercent, template)
      .then((jobId) => {
        setUploadPercent(null);
        const pending: PendingJob = { jobId, fileName: target.name, title, context, template, recordId, language, startedAt: Date.now() };
        writePendingJob(pending);
        setPendingJob(pending);
      })
      .catch((error: unknown) => {
        setUploadPercent(null);
        setAnalyzingId(null);
        setJob({ phase: 'error', message: getAnalysisErrorMessage(error) });
      });
  };

  const submitFile = () => {
    if (!file) return;
    runAnalysis(file, undefined, uploadTitle, uploadContext, uploadTemplate);
    setUploadTitle('');
  };

  const retryAnalysis = () => {
    const last = lastRunRef.current;
    if (last) runAnalysis(last.file, last.recordId, last.title, last.context, last.template);
  };

  const openSaved = (record: SavedAnalysis) => {
    setActiveAnalysis(record);
    setActiveTab('summary');
    setFile(null);
    setDrawerOpen(false);
    if (job.phase === 'error') setJob({ phase: 'idle' });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const deleteSaved = (record: SavedAnalysis) => {
    if (!window.confirm(`Supprimer l’analyse « ${displayName(record)} » de l’historique ?`)) return;
    if (activeAnalysis?.id === record.id) setActiveAnalysis(null);
    void removeAnalysis(record.id).then(() => setMessage('Analyse supprimée de l’historique.')).catch(() => setMessage('La suppression a échoué.')).then(refreshSaved);
  };

  const clearSaved = () => {
    if (!saved.length || !window.confirm('Supprimer toutes les analyses de l’historique ? Cette action est définitive.')) return;
    setActiveAnalysis(null);
    void clearAnalyses().then(() => setMessage('Historique vidé.')).catch(() => setMessage('La suppression a échoué.')).then(refreshSaved);
  };

  const classifySaved = (record: SavedAnalysis) => {
    const next = window.prompt('Événement ou contexte (laisser vide pour retirer) :', record.context ?? '');
    if (next === null) return;
    const updated: SavedAnalysis = { ...record, context: next.trim() || undefined };
    if (activeAnalysis?.id === record.id) setActiveAnalysis(updated);
    void putAnalysis(updated).catch(() => setMessage('Le classement n’a pas pu être enregistré.')).then(refreshSaved);
  };

  const exportInput = (record: SavedAnalysis) => ({
    title: record.title?.trim() || record.fileName.replace(/\.[^.]+$/, ''),
    context: record.context,
    createdAt: record.createdAt,
    result: record.result,
  });

  const exportWord = () => {
    if (!activeAnalysis) return;
    downloadWord(exportInput(activeAnalysis));
    setMessage('Le document Word a été téléchargé.');
  };

  const exportPdf = () => {
    if (!activeAnalysis) return;
    downloadPdf(exportInput(activeAnalysis));
    setMessage('Le PDF a été téléchargé.');
  };

  const restoreInputRef = useRef<HTMLInputElement>(null);

  // Le bouton « retour » du téléphone ferme l'historique au lieu de quitter l'application.
  useEffect(() => {
    if (!drawerOpen) return;
    window.history.pushState({ drawer: true }, '');
    const onPop = () => setDrawerOpen(false);
    window.addEventListener('popstate', onPop);
    return () => {
      window.removeEventListener('popstate', onPop);
      if (window.history.state?.drawer) window.history.back();
    };
  }, [drawerOpen]);

  const saveBackup = () => {
    if (!saved.length) {
      setMessage('Il n’y a encore rien à sauvegarder.');
      return;
    }
    const url = URL.createObjectURL(new Blob([buildBackup(saved)], { type: 'application/json' }));
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = backupFileName();
    anchor.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
    setMessage(`Sauvegarde téléchargée (${saved.length} analyse${saved.length > 1 ? 's' : ''}).`);
  };

  const restoreBackup = async (backup?: File) => {
    if (!backup) return;
    const parsed = parseBackup(await backup.text());
    if (!parsed.ok) {
      setMessage(parsed.error);
      return;
    }
    try {
      for (const record of parsed.analyses) await putAnalysis(record);
      await refreshSaved();
      const count = parsed.analyses.length;
      setMessage(`${count} analyse${count > 1 ? 's' : ''} restaurée${count > 1 ? 's' : ''}${parsed.skipped ? `, ${parsed.skipped} ignorée${parsed.skipped > 1 ? 's' : ''} (format invalide)` : ''}.`);
    } catch {
      setMessage('La restauration a échoué.');
    }
  };

  // Historique : contextes connus, recherche et regroupement par contexte.
  const contextOptions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const record of saved) {
      const name = record.context?.trim();
      if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    return [...counts.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => a.name.localeCompare(b.name, 'fr'));
  }, [saved]);
  const knownContexts = useMemo(() => contextOptions.map((option) => option.name), [contextOptions]);
  const noContextCount = saved.filter((record) => !record.context?.trim()).length;

  const searchIndex = useMemo(() => {
    const index = new Map<string, string>();
    for (const record of saved) {
      const { result: content } = record;
      index.set(
        record.id,
        [record.title, record.fileName, record.context, content.summary, ...content.keyPoints, ...(content.actionItems ?? []), content.detailedSynthesis, content.transcription]
          .filter(Boolean)
          .join('\n')
          .toLowerCase(),
      );
    }
    return index;
  }, [saved]);

  const filteredSaved = useMemo(() => {
    const query = historyQuery.trim().toLowerCase();
    return saved.filter((record) => {
      const context = record.context?.trim() ?? '';
      const matchesContext = historyContext === '' ? true : historyContext === NO_CONTEXT ? context === '' : context === historyContext;
      if (!matchesContext) return false;
      return !query || (searchIndex.get(record.id) ?? '').includes(query);
    });
  }, [saved, historyQuery, historyContext, searchIndex]);

  const groupedSaved = useMemo(() => {
    const groups = new Map<string, SavedAnalysis[]>();
    for (const record of filteredSaved) {
      const key = record.context?.trim() ?? '';
      groups.set(key, [...(groups.get(key) ?? []), record]);
    }
    return [...groups.entries()]
      .map(([name, items]) => ({ name, items }))
      .sort((a, b) => (a.name === '' ? 1 : b.name === '' ? -1 : a.name.localeCompare(b.name, 'fr')));
  }, [filteredSaved]);

  const renderSavedItem = (record: SavedAnalysis) => (
    <div className="recent-item" key={record.id}>
      <button type="button" className="recent-card" onClick={() => openSaved(record)} data-testid={`card-recent-${record.id}`}>
        <span className="recent-play"><Headphones size={16} /></span>
        <span className="recent-details">
          <span className="recent-name">{displayName(record)}</span>
          <span className="recent-meta">
            <span>{formatDate(record.createdAt)}</span>
            {record.context && <span className="recent-tag">{record.context}</span>}
            {record.language && <><Languages size={11} /><span>{record.language}</span></>}
          </span>
          <span className="recent-summary">{record.result.summary}</span>
        </span>
      </button>
      <button type="button" className="recent-classify" onClick={() => classifySaved(record)} aria-label={`Classer ${displayName(record)}`} data-testid={`button-classify-recent-${record.id}`}>
        <Tag size={15} />
      </button>
      <button type="button" className="recent-delete" onClick={() => deleteSaved(record)} aria-label={`Supprimer ${displayName(record)}`} data-testid={`button-delete-recent-${record.id}`}>
        <Trash2 size={15} />
      </button>
    </div>
  );

  const copyResults = async () => {
    if (!activeAnalysis) return;
    try {
      await navigator.clipboard.writeText(resultAsText(activeAnalysis.result, displayName(activeAnalysis), activeAnalysis.title, activeAnalysis.context));
      setMessage('Résultats copiés dans le presse-papiers.');
    } catch {
      setMessage('La copie n’a pas abouti. Vérifiez les autorisations du navigateur.');
    }
  };

  const downloadResults = () => {
    if (!activeAnalysis) return;
    const blob = new Blob([resultAsText(activeAnalysis.result, displayName(activeAnalysis), activeAnalysis.title, activeAnalysis.context)], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `${fileBaseName(activeAnalysis.title?.trim() || activeAnalysis.fileName.replace(/\.[^.]+$/, ''))}-synthese.txt`;
    anchor.click();
    URL.revokeObjectURL(url);
    setMessage('Le fichier de synthèse a été téléchargé.');
  };

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragging(false);
    chooseFile(event.dataTransfer.files[0]);
  };

  const result = activeAnalysis?.result;
  const healthAvailable = health.data?.status === 'ok';

  return (
    <div className="app-shell">
      <header className="topbar">
        <a className="brand" href="/" data-testid="link-home" aria-label="Audio Synthèse, accueil">
          <img className="brand-mark" src="/favicon.png" alt="" />
          <span className="brand-name">audio <span>synthèse</span></span>
        </a>
        <div className="topbar-right">
          <span className="privacy-note" data-testid="status-service">
            <span className="health-dot" style={{ opacity: healthAvailable ? 1 : health.isLoading ? 0.5 : 0.65 }} />
            {healthAvailable ? 'Espace prêt à vous écouter' : health.isLoading ? 'Connexion en cours' : 'Votre espace de travail'}
          </span>
          <button className="top-icon" type="button" aria-label="Changer de code d’accès ou de clé Gemini" onClick={() => { if (window.confirm('Se déconnecter ? Vous devrez ressaisir votre code d’accès ou votre clé Gemini.')) signOut(); }} data-testid="button-sign-out">
            <LogOut size={17} />
          </button>
          <button className="top-icon" type="button" aria-label="Afficher les analyses récentes" onClick={() => setDrawerOpen(true)} data-testid="button-open-recent-top">
            <Clock3 size={17} />
          </button>
        </div>
      </header>

      <main className="workspace">
        <section className="intro-row" aria-labelledby="page-title">
          <div>
            <div className="eyebrow">Un espace pour mieux écouter</div>
            <h1 className="headline" id="page-title">Du son aux idées,<br /><em>en toute clarté.</em></h1>
            <p className="intro-copy">Déposez un enregistrement. Retrouvez l’essentiel, les mots justes et une synthèse facile à relire — à votre rythme.</p>
          </div>
          <button className="recent-trigger" type="button" onClick={() => setDrawerOpen(true)} data-testid="button-open-recent">
            <Clock3 size={15} /> Mes analyses récentes <span className="recent-count" data-testid="text-recent-count">{saved.length}</span>
          </button>
        </section>

        <RecorderPanel onAnalyze={(f, id, t, c, m) => runAnalysis(f, id, t, c, m)} analyzingId={analyzingId} busy={isAnalyzing} version={recordingsVersion} contexts={knownContexts} />

        <section className="main-grid" aria-label="Nouvelle analyse audio">
          <div className="panel upload-panel">
            <div className="panel-heading">
              <div>
                <h2 className="panel-title">Commencer une analyse</h2>
                <p className="panel-subtitle">Un fichier audio, et nous nous occupons du reste.</p>
              </div>
              <span className="step-label">ÉTAPE 01 / 03</span>
            </div>
            <div
              className={`drop-zone${dragging ? ' is-dragging' : ''}`}
              onDragOver={(event) => { event.preventDefault(); setDragging(true); }}
              onDragLeave={() => setDragging(false)}
              onDrop={onDrop}
              data-testid="dropzone-audio"
            >
              <div className="upload-symbol"><Upload size={20} /></div>
              <p className="drop-title">{dragging ? 'Déposez votre audio ici' : 'Glissez votre fichier ici'}</p>
              <p className="drop-caption">ou choisissez-le depuis votre appareil<br />MP3, WAV, M4A, AAC, OGG, WEBM, FLAC · 500 Mo max.</p>
              <button type="button" className="browse-button" onClick={() => fileInputRef.current?.click()} data-testid="button-browse-audio">
                Parcourir les fichiers
              </button>
              <input
                ref={fileInputRef}
                className="file-input"
                type="file"
                accept="audio/*,.mp3,.wav,.m4a,.aac,.ogg,.webm,.flac"
                onChange={(event) => chooseFile(event.target.files?.[0])}
                data-testid="input-audio-file"
                aria-label="Choisir un fichier audio"
              />
            </div>
            {file && (
              <div className="file-row" data-testid="file-selected">
                <FileAudio2 className="file-icon" size={20} />
                <div className="file-meta">
                  <span className="file-name" data-testid="text-selected-filename">{file.name}</span>
                  <span className="file-size">{formatBytes(file.size)} · prêt à être analysé</span>
                </div>
                <button className="subtle-icon" type="button" onClick={() => { setFile(null); if (job.phase === 'error') setJob({ phase: 'idle' }); }} aria-label="Retirer le fichier" data-testid="button-remove-file">
                  <X size={16} />
                </button>
              </div>
            )}
            {file && (
              <div className="upload-fields">
                <input className="rec-title-input" type="text" value={uploadTitle} maxLength={120} onChange={(event) => setUploadTitle(event.target.value)} placeholder="Titre (facultatif)" data-testid="input-upload-title" />
                <input className="rec-title-input" type="text" list="context-suggestions" value={uploadContext} maxLength={80} onChange={(event) => setUploadContext(event.target.value)} placeholder="Événement ou contexte (facultatif)" data-testid="input-upload-context" />
                <label className="rec-template">
                  <span>Modèle de synthèse</span>
                  <select value={uploadTemplate} onChange={(event) => { setUploadTemplate(event.target.value); saveTemplate(event.target.value); }} data-testid="select-upload-template">
                    {TEMPLATES.map((option) => <option key={option.id} value={option.id}>{option.label} — {option.hint}</option>)}
                  </select>
                </label>
              </div>
            )}
            <div className="upload-footer">
              <div className="language-field">
                <label htmlFor="language-select">Langue parlée <span>(facultatif)</span></label>
                <select id="language-select" className="language-select" value={language} onChange={(event) => setLanguage(event.target.value)} data-testid="select-language">
                  <option value="">Détection automatique</option>
                  <option value="Français">Français</option>
                  <option value="English">English</option>
                  <option value="Español">Español</option>
                  <option value="Deutsch">Deutsch</option>
                  <option value="Italiano">Italiano</option>
                  <option value="Português">Português</option>
                  <option value="日本語">日本語</option>
                  <option value="中文">中文</option>
                </select>
              </div>
              <button className="primary-button" type="button" onClick={submitFile} disabled={!file || isAnalyzing} data-testid="button-analyze-audio">
                {isAnalyzing ? <><LoaderCircle size={15} className="spin-icon" /> Analyse en cours</> : <>Lancer l’analyse <span aria-hidden="true">→</span></>}
              </button>
            </div>
          </div>
          <aside className="panel side-note">
            <div className="note-mark"><Mic2 size={20} strokeWidth={1.5} /></div>
            <div>
              <blockquote>« L’essentiel n’est pas de tout retenir, <em>mais de ne rien perdre d’important.</em> »</blockquote>
              <div className="note-byline">Votre écoute, mise en lumière</div>
            </div>
            <div className="trust-row"><ShieldCheck size={16} /> Vos fichiers sont transmis de façon sécurisée<br />et vos résultats restent dans ce navigateur.</div>
          </aside>
        </section>

        <section className="process-strip" aria-label="Les étapes d'une analyse">
          <div className="process-step"><span className="step-num">01</span>Votre enregistrement</div>
          <div className="process-step"><span className="step-num">02</span>Écoute & transcription</div>
          <div className="process-step"><span className="step-num">03</span>Notes prêtes à relire</div>
        </section>

        {isAnalyzing && (
          <section className="panel progress-panel" aria-live="polite" data-testid="status-analysis-progress">
            <div className="progress-head"><span>{uploadPercent !== null ? `Envoi du fichier… ${uploadPercent} % (gardez cette page ouverte)` : 'Nous prenons le temps de bien écouter. Vous pouvez quitter cette page : l’analyse continue.'}</span><span>{['01', '02', '03'][progressStep]} / 03</span></div>
            <p className="progress-caption">Votre enregistrement est en cours de transformation en notes fiables.</p>
            <div className="progress-steps">
              {['Préparation du fichier', 'Transcription de l’audio', 'Rédaction de la synthèse'].map((label, index) => (
                <div className={`progress-item${index <= progressStep ? ' active' : ''}`} key={label}>
                  <span className="progress-icon">{index < progressStep ? <Check size={12} /> : index === progressStep ? <LoaderCircle size={12} className="spin-icon" /> : <span>{index + 1}</span>}</span>{label}
                </div>
              ))}
            </div>
          </section>
        )}

        {job.phase === 'error' && (
          <div className="error-box" role="alert" data-testid="status-analysis-error">
            <span>{job.message}</span>
            {lastRunRef.current && <button className="retry-button" type="button" onClick={retryAnalysis} data-testid="button-retry-analysis"><RefreshCw size={12} /> Réessayer</button>}
          </div>
        )}

        {result && activeAnalysis && (
          <section className="result-section" aria-labelledby="result-title" data-testid="result-analysis">
            <div className="result-topline">
              <div>
                <div className="eyebrow">Votre espace de notes</div>
                <h2 className="result-title" id="result-title">L’essentiel, au clair.</h2>
                <div className="result-source" data-testid="text-result-source">{displayName(activeAnalysis)}{activeAnalysis.context ? ` · ${activeAnalysis.context}` : ''}{activeAnalysis.template && activeAnalysis.template !== 'standard' ? ` · ${templateLabel(activeAnalysis.template)}` : ''} · {formatDate(activeAnalysis.createdAt)}</div>
              </div>
              <div className="result-actions">
                <button className="action-button" type="button" onClick={copyResults} data-testid="button-copy-results"><FileText size={14} /> Copier</button>
                <button className="action-button" type="button" onClick={downloadResults} data-testid="button-download-results"><ArrowDownToLine size={14} /> Télécharger</button>
                <button className="action-button" type="button" onClick={exportWord} data-testid="button-export-word"><FileText size={14} /> Word</button>
                <button className="action-button" type="button" onClick={exportPdf} data-testid="button-export-pdf"><FileText size={14} /> PDF</button>
              </div>
            </div>
            <div className="result-layout">
              <nav className="panel result-tabs" aria-label="Sections des résultats" data-testid="nav-result-tabs">
                {tabs.map(({ id, label, icon: Icon }) => (
                  <button key={id} type="button" className={`tab-button${activeTab === id ? ' active' : ''}`} onClick={() => setActiveTab(id)} aria-current={activeTab === id ? 'page' : undefined} data-testid={`tab-result-${id}`}>
                    <Icon size={15} /> {label}{id === 'points' && <span className="tab-count">{result.keyPoints.length}</span>}{id === 'actions' && <span className="tab-count">{(result.actionItems ?? []).length}</span>}
                  </button>
                ))}
              </nav>
              <article className="panel result-content" data-testid={`content-result-${activeTab}`}>
                {activeTab === 'summary' && <>
                  <div className="content-kicker"><Sparkles size={14} /> En bref</div>
                  <p className="content-text" data-testid="text-result-summary">{result.summary}</p>
                </>}
                {activeTab === 'points' && <>
                  <div className="content-kicker"><CheckCircle2 size={14} /> Les points à retenir <span className="tab-count">{result.keyPoints.length}</span></div>
                  {result.keyPoints.length ? <ul className="key-list" data-testid="list-result-key-points">{result.keyPoints.map((point, index) => <li key={`${index}-${point}`} data-testid={`item-key-point-${index}`}><span className="key-bullet">{String(index + 1).padStart(2, '0')}</span><span>{point}</span></li>)}</ul> : <p className="content-text">Aucun point clé n’a été dégagé.</p>}
                </>}
                {activeTab === 'actions' && <>
                  <div className="content-kicker"><ListChecks size={14} /> Actions à entreprendre <span className="tab-count">{(result.actionItems ?? []).length}</span></div>
                  {(result.actionItems ?? []).length ? <ul className="key-list" data-testid="list-result-actions">{(result.actionItems ?? []).map((action, index) => <li key={`${index}-${action}`} data-testid={`item-action-${index}`}><span className="key-bullet">{String(index + 1).padStart(2, '0')}</span><span>{action}</span></li>)}</ul> : <p className="content-text">Aucune action à entreprendre n’a été relevée dans cet enregistrement.</p>}
                </>}
                {activeTab === 'transcription' && <>
                  <div className="content-kicker"><AudioLines size={14} /> Transcription intégrale</div>
                  <p className="content-text" data-testid="text-result-transcription">{result.transcription || 'La transcription n’est pas disponible.'}</p>
                </>}
                {activeTab === 'synthesis' && <>
                  <div className="content-kicker"><FileText size={14} /> Synthèse détaillée</div>
                  <div className="md-view" data-testid="text-result-detailed-synthesis"><MarkdownView text={withTitle(result.detailedSynthesis, activeAnalysis.title)} /></div>
                </>}
              </article>
            </div>
          </section>
        )}

        {message && <div className="footer-note" role="status" data-testid="status-feedback"><CheckCircle2 size={14} /> {message}</div>}
        {!message && <footer className="footer-note"><LockKeyhole size={12} /> Un espace personnel, <span>sans complication.</span></footer>}
      </main>

      {drawerOpen && <>
        <div className="drawer-backdrop" onClick={() => setDrawerOpen(false)} data-testid="drawer-backdrop" />
        <aside className="recent-drawer" role="dialog" aria-modal="true" aria-labelledby="recent-title" data-testid="panel-recent-analyses">
          <div className="drawer-head">
            <div>
              <button type="button" className="action-button" style={{ marginBottom: 10 }} onClick={() => { setDrawerOpen(false); window.scrollTo({ top: 0, behavior: 'smooth' }); }} data-testid="button-back-home"><ArrowLeft size={14} /> Retour à l’accueil</button>
              <div className="eyebrow">À portée de main</div>
              <h2 className="drawer-title" id="recent-title">Vos analyses</h2>
            </div>
            <button type="button" className="top-icon" aria-label="Fermer les analyses récentes" onClick={() => setDrawerOpen(false)} data-testid="button-close-recent"><PanelRightClose size={18} /></button>
          </div>
          <p className="drawer-intro">Retrouvez ici les synthèses sauvegardées sur cet appareil. Elles ne quittent pas votre navigateur.</p>
          <div className="history-backup">
            <button type="button" className="action-button" onClick={saveBackup} data-testid="button-backup-save"><ArrowDownToLine size={14} /> Sauvegarder</button>
            <button type="button" className="action-button" onClick={() => restoreInputRef.current?.click()} data-testid="button-backup-restore"><Upload size={14} /> Restaurer</button>
            <input ref={restoreInputRef} type="file" accept=".json,application/json" hidden onChange={(event) => { void restoreBackup(event.target.files?.[0]); event.target.value = ''; }} />
          </div>
          {saved.length > 0 && (
            <div className="history-tools">
              <label className="history-search">
                <Search size={14} />
                <input type="search" value={historyQuery} onChange={(event) => setHistoryQuery(event.target.value)} placeholder="Rechercher (titre, contexte, contenu…)" data-testid="input-history-search" />
              </label>
              {contextOptions.length > 0 && (
                <div className="history-chips" role="group" aria-label="Filtrer par événement ou contexte">
                  <button type="button" className={`chip${historyContext === '' ? ' active' : ''}`} onClick={() => setHistoryContext('')}>Tous <span>{saved.length}</span></button>
                  {contextOptions.map(({ name, count }) => (
                    <button key={name} type="button" className={`chip${historyContext === name ? ' active' : ''}`} onClick={() => setHistoryContext(name)}>{name} <span>{count}</span></button>
                  ))}
                  {noContextCount > 0 && (
                    <button type="button" className={`chip${historyContext === NO_CONTEXT ? ' active' : ''}`} onClick={() => setHistoryContext(NO_CONTEXT)}>Sans contexte <span>{noContextCount}</span></button>
                  )}
                </div>
              )}
            </div>
          )}
          {saved.length === 0 ? (
            <div className="empty-recent" data-testid="empty-recent-analyses">
              <Clock3 size={22} className="empty-recent-icon" />
              <strong>Votre espace est encore neuf.</strong>
              <p>Vos analyses terminées apparaîtront ici, prêtes à être retrouvées.</p>
            </div>
          ) : filteredSaved.length === 0 ? (
            <div className="empty-recent" data-testid="empty-history-search">
              <Search size={22} className="empty-recent-icon" />
              <strong>Aucun résultat.</strong>
              <p>Essayez d’autres mots ou changez de contexte.</p>
            </div>
          ) : (
            <div className="recent-list" data-testid="list-recent-analyses">
              {groupedSaved.map(({ name, items }) => (
                <div className="recent-group" key={name || NO_CONTEXT}>
                  {contextOptions.length > 0 && <h3 className="recent-group-title">{name || 'Sans contexte'} <span>{items.length}</span></h3>}
                  {items.map(renderSavedItem)}
                </div>
              ))}
              <button type="button" className="action-button recent-clear" onClick={clearSaved} data-testid="button-clear-recent">Vider l’historique</button>
            </div>
          )}
        </aside>
      </>}
    </div>
  );
}

function Router() {
  return (
    <RoutedErrorBoundary>
      <Switch>
        <Route path="/" component={Home} />
        <Route component={NotFound} />
      </Switch>
    </RoutedErrorBoundary>
  );
}

function RoutedErrorBoundary({ children }: { children: ReactNode }) {
  const [location] = useLocation();
  return <ErrorBoundary resetKey={location}>{children}</ErrorBoundary>;
}

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <AccessGate>
          <WouterRouter base={import.meta.env.BASE_URL.replace(/\/$/, '')}>
            <Router />
          </WouterRouter>
        </AccessGate>
        <Toaster />
      </TooltipProvider>
    </QueryClientProvider>
  );
}

export default App;
