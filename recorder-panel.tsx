import { useEffect, useRef, useState } from 'react';
import { ArrowDownToLine, Check, FileAudio2, LoaderCircle, Mic, Square, Trash2 } from 'lucide-react';
import {
  appendChunk,
  createDraft,
  deleteDraft,
  deleteRecording,
  listRecordings,
  recoverStaleDrafts,
  renameRecording,
  saveRecording,
  setRecordingTemplate,
  type StoredRecording,
} from '@/lib/recordings-db';
import { TEMPLATES, loadTemplate, saveTemplate } from '@/lib/templates';

const MAX_RECORDING_SECONDS = 60 * 60;

type WakeLockSentinelLike = { release: () => Promise<void> };
type NavigatorWithWakeLock = Navigator & {
  wakeLock?: { request: (type: 'screen') => Promise<WakeLockSentinelLike> };
};

function pickFormat(): { mimeType: string; extension: string } {
  const candidates = [
    { mimeType: 'audio/webm;codecs=opus', extension: 'webm' },
    { mimeType: 'audio/webm', extension: 'webm' },
    { mimeType: 'audio/mp4', extension: 'm4a' },
    { mimeType: 'audio/ogg;codecs=opus', extension: 'ogg' },
  ];
  for (const candidate of candidates) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(candidate.mimeType)) return candidate;
  }
  return { mimeType: '', extension: 'webm' };
}

function formatDuration(totalSeconds: number) {
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = Math.floor(totalSeconds % 60);
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

function formatSize(bytes: number) {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} Ko`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} Mo`;
}

function formatWhen(value: string) {
  return new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date(value));
}

function defaultName(extension: string) {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `Enregistrement-${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}-${pad(now.getHours())}h${pad(now.getMinutes())}.${extension}`;
}

function RecordingRow({
  recording,
  busy,
  analyzing,
  onAnalyze,
  onDelete,
  onRename,
  onTemplateChange,
}: {
  recording: StoredRecording;
  busy: boolean;
  analyzing: boolean;
  onAnalyze: () => void;
  onDelete: () => void;
  onRename: () => void;
  onTemplateChange: (template: string) => void;
}) {
  const [playerUrl, setPlayerUrl] = useState<string | null>(null);

  useEffect(() => {
    return () => {
      if (playerUrl) URL.revokeObjectURL(playerUrl);
    };
  }, [playerUrl]);

  const download = () => {
    const url = URL.createObjectURL(recording.blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = recording.name;
    anchor.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
  };

  return (
    <div className="rec-row" data-testid={`row-recording-${recording.id}`}>
      <div className="rec-row-main">
        <FileAudio2 className="file-icon" size={20} />
        <div className="file-meta">
          <span className="file-name">{recording.title || recording.name}{recording.context && <span className="rec-context-tag">{recording.context}</span>}</span>
          <span className="file-size">
            {formatWhen(recording.createdAt)} · {formatDuration(recording.durationSec)} · {formatSize(recording.blob.size)}
            {recording.analyzedAt ? ' · déjà analysé' : ' · en attente'}
          </span>
        </div>
      </div>
      <label className="rec-template">
        <span>Modèle</span>
        <select value={recording.template ?? 'standard'} onChange={(event) => onTemplateChange(event.target.value)} disabled={analyzing} data-testid={`select-recording-template-${recording.id}`}>
          {TEMPLATES.map((template) => <option key={template.id} value={template.id}>{template.label}</option>)}
        </select>
      </label>
      {playerUrl && <audio className="rec-player" controls src={playerUrl} />}
      <div className="rec-actions">
        <button className="primary-button rec-analyze" type="button" onClick={onAnalyze} disabled={busy} data-testid={`button-analyze-recording-${recording.id}`}>
          {analyzing ? <><LoaderCircle size={14} className="spin-icon" /> Analyse en cours</> : recording.analyzedAt ? 'Analyser à nouveau' : 'Analyser'}
        </button>
        <button
          className="action-button"
          type="button"
          onClick={() => setPlayerUrl((current) => (current ? null : URL.createObjectURL(recording.blob)))}
        >
          {playerUrl ? 'Masquer' : 'Écouter'}
        </button>
        <button className="action-button" type="button" onClick={onRename} disabled={analyzing}>Titre</button>
        <button className="action-button" type="button" onClick={download} aria-label="Télécharger l’audio">
          <ArrowDownToLine size={14} />
        </button>
        <button className="action-button" type="button" onClick={onDelete} disabled={analyzing} aria-label="Supprimer l’enregistrement">
          <Trash2 size={14} />
        </button>
      </div>
    </div>
  );
}

export function RecorderPanel({
  onAnalyze,
  analyzingId,
  busy,
  version,
  contexts,
}: {
  onAnalyze: (file: File, recordId: string, title?: string, context?: string, template?: string) => void;
  analyzingId: string | null;
  busy: boolean;
  version: number;
  contexts: string[];
}) {
  const [recording, setRecording] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [items, setItems] = useState<StoredRecording[]>([]);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [title, setTitle] = useState('');
  const [backupActive, setBackupActive] = useState(false);
  const chunkIndexRef = useRef(0);
  const writeChainRef = useRef<Promise<unknown>>(Promise.resolve());
  const titleRef = useRef('');
  const [context, setContext] = useState('');
  const contextRef = useRef('');
  const [template, setTemplate] = useState(loadTemplate);
  const templateRef = useRef(template);

  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const startedAtRef = useRef(0);
  const timerRef = useRef<number | null>(null);
  const wakeLockRef = useRef<WakeLockSentinelLike | null>(null);
  const recordingRef = useRef(false);

  const refresh = async () => {
    try {
      setItems(await listRecordings());
    } catch {
      setError('Impossible de lire les enregistrements sauvegardés sur cet appareil.');
    }
  };

  useEffect(() => {
    void refresh();
  }, [version]);

  // Au chargement : retrouve les enregistrements interrompus par une fermeture ou un plantage.
  useEffect(() => {
    void recoverStaleDrafts()
      .then((count) => {
        if (count > 0) {
          setNotice(count === 1 ? 'Un enregistrement interrompu a été retrouvé et ajouté à votre liste.' : `${count} enregistrements interrompus ont été retrouvés et ajoutés à votre liste.`);
          return refresh();
        }
        return undefined;
      })
      .catch(() => undefined);
  }, []);

  const requestWakeLock = async () => {
    try {
      wakeLockRef.current = (await (navigator as NavigatorWithWakeLock).wakeLock?.request('screen')) ?? null;
    } catch {
      wakeLockRef.current = null;
    }
  };

  const releaseWakeLock = () => {
    void wakeLockRef.current?.release().catch(() => undefined);
    wakeLockRef.current = null;
  };

  const cleanup = () => {
    if (timerRef.current !== null) window.clearInterval(timerRef.current);
    timerRef.current = null;
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    releaseWakeLock();
    recordingRef.current = false;
    setRecording(false);
    setBackupActive(false);
  };

  // Avertit avant de quitter la page pendant un enregistrement, et reprend le verrou d'écran.
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (!recordingRef.current) return;
      event.preventDefault();
      event.returnValue = '';
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible' && recordingRef.current) void requestWakeLock();
    };
    window.addEventListener('beforeunload', warn);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('beforeunload', warn);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, []);

  useEffect(() => () => cleanup(), []);

  const stop = () => {
    const recorder = recorderRef.current;
    if (recorder && recorder.state !== 'inactive') recorder.stop();
  };

  const start = async () => {
    setError('');
    setNotice('');
    if (typeof MediaRecorder === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      setError('Votre navigateur ne permet pas d’enregistrer ici. Essayez Chrome ou Safari à jour.');
      return;
    }
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      setError('Le micro n’est pas accessible. Autorisez-le dans les réglages du navigateur, puis réessayez.');
      return;
    }

    const format = pickFormat();
    let recorder: MediaRecorder;
    try {
      recorder = new MediaRecorder(stream, {
        ...(format.mimeType ? { mimeType: format.mimeType } : {}),
        audioBitsPerSecond: 32000,
      });
    } catch {
      stream.getTracks().forEach((track) => track.stop());
      setError('L’enregistrement n’a pas pu démarrer sur cet appareil.');
      return;
    }

    streamRef.current = stream;
    recorderRef.current = recorder;
    chunksRef.current = [];

    // Sauvegarde de secours : chaque morceau audio est aussi écrit sur l'appareil au fur et à mesure.
    const draftId = `${Date.now()}`;
    const draftName = defaultName(format.extension);
    const draftType = recorder.mimeType || format.mimeType || 'audio/webm';
    chunkIndexRef.current = 0;
    writeChainRef.current = createDraft({
      id: draftId,
      name: draftName,
      title: titleRef.current.trim() || undefined,
      context: contextRef.current.trim() || undefined,
      template: templateRef.current,
      mimeType: draftType,
      startedAt: Date.now(),
      updatedAt: Date.now(),
      chunkCount: 0,
    })
      .then(() => setBackupActive(true))
      .catch(() => undefined);

    recorder.ondataavailable = (event) => {
      if (event.data.size > 0) {
        chunksRef.current.push(event.data);
        const index = chunkIndexRef.current;
        chunkIndexRef.current += 1;
        writeChainRef.current = writeChainRef.current
          .then(() => appendChunk(draftId, index, event.data, titleRef.current, contextRef.current))
          .catch(() => undefined);
      }
    };
    recorder.onerror = () => {
      setError('L’enregistrement a rencontré un problème.');
    };
    recorder.onstop = async () => {
      const durationSec = Math.round((Date.now() - startedAtRef.current) / 1000);
      const type = recorder.mimeType || format.mimeType || 'audio/webm';
      const blob = new Blob(chunksRef.current, { type });
      chunksRef.current = [];
      cleanup();
      if (blob.size === 0) {
        await writeChainRef.current;
        await deleteDraft(draftId).catch(() => undefined);
        setError('Aucun son n’a été enregistré.');
        return;
      }
      const record: StoredRecording = {
        id: draftId,
        name: draftName,
        title: titleRef.current.trim() || undefined,
        context: contextRef.current.trim() || undefined,
        template: templateRef.current,
        createdAt: new Date().toISOString(),
        durationSec,
        mimeType: type,
        blob,
      };
      try {
        await saveRecording(record);
        await writeChainRef.current;
        await deleteDraft(draftId).catch(() => undefined);
        setNotice('Enregistrement sauvegardé : il vous attend ci-dessous.');
        titleRef.current = '';
        setTitle('');
        await refresh();
      } catch {
        setError('La sauvegarde a échoué (espace insuffisant ?). L’enregistrement est téléchargé à la place.');
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = record.name;
        anchor.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
      }
    };

    startedAtRef.current = Date.now();
    setElapsed(0);
    recordingRef.current = true;
    setRecording(true);
    recorder.start(5000);
    void requestWakeLock();
    timerRef.current = window.setInterval(() => {
      const seconds = Math.floor((Date.now() - startedAtRef.current) / 1000);
      setElapsed(seconds);
      if (seconds >= MAX_RECORDING_SECONDS) stop();
    }, 500);
  };

  // Suggestions : contextes déjà utilisés dans l'historique et dans la liste en attente.
  const suggestions = Array.from(new Set([...contexts, ...items.map((item) => item.context?.trim() ?? '')].filter(Boolean))).sort((a, b) => a.localeCompare(b, 'fr'));

  const rename = async (item: StoredRecording) => {
    const nextTitle = window.prompt('Titre de l’enregistrement :', item.title ?? '');
    if (nextTitle === null) return;
    const nextContext = window.prompt('Événement ou contexte (laisser vide pour aucun) :', item.context ?? '');
    try {
      await renameRecording(item.id, nextTitle, nextContext === null ? undefined : nextContext);
      await refresh();
    } catch {
      setError('Le titre n’a pas pu être modifié.');
    }
  };

  const changeTemplate = async (item: StoredRecording, value: string) => {
    try {
      await setRecordingTemplate(item.id, value);
      await refresh();
    } catch {
      setError('Le modèle n’a pas pu être modifié.');
    }
  };

  const remove = async (item: StoredRecording) => {
    if (!window.confirm(`Supprimer « ${item.title || item.name} » ? Cette action est définitive.`)) return;
    try {
      await deleteRecording(item.id);
      await refresh();
    } catch {
      setError('La suppression a échoué.');
    }
  };

  return (
    <section className="panel rec-panel" aria-label="Enregistrer et mettre en attente" data-testid="panel-recorder">
      <div className="panel-heading">
        <div>
          <h2 className="panel-title">Enregistrer</h2>
          <p className="panel-subtitle">Enregistrez maintenant, analysez plus tard. Vos enregistrements restent sur cet appareil.</p>
        </div>
        <span className="step-label">{items.length ? `${items.length} EN ATTENTE` : 'PRÊT'}</span>
      </div>

      <input
        className="rec-title-input"
        type="text"
        value={title}
        maxLength={120}
        placeholder="Titre de l’enregistrement (facultatif)"
        onChange={(event) => {
          titleRef.current = event.target.value;
          setTitle(event.target.value);
        }}
        data-testid="input-recording-title"
      />
      <input
        className="rec-title-input"
        type="text"
        list="context-suggestions"
        value={context}
        maxLength={80}
        placeholder="Événement ou contexte (ex. Visite lycée, Réunion d’équipe)"
        onChange={(event) => {
          contextRef.current = event.target.value;
          setContext(event.target.value);
        }}
        data-testid="input-recording-context"
      />
      <label className="rec-template rec-template-new">
        <span>Modèle de synthèse</span>
        <select
          value={template}
          onChange={(event) => {
            templateRef.current = event.target.value;
            setTemplate(event.target.value);
            saveTemplate(event.target.value);
          }}
          data-testid="select-recording-new-template"
        >
          {TEMPLATES.map((option) => <option key={option.id} value={option.id}>{option.label} — {option.hint}</option>)}
        </select>
      </label>
      <datalist id="context-suggestions">
        {suggestions.map((name) => <option key={name} value={name} />)}
      </datalist>

      <div className="rec-controls">
        {recording ? (
          <button className="primary-button rec-stop" type="button" onClick={stop} data-testid="button-stop-recording">
            <Square size={14} /> Terminer · {formatDuration(elapsed)}
          </button>
        ) : (
          <button className="primary-button" type="button" onClick={() => void start()} data-testid="button-start-recording">
            <Mic size={15} /> Nouvel enregistrement
          </button>
        )}
        {recording && <span className="rec-live"><span className="rec-dot" /> Enregistrement en cours{backupActive ? ' — sauvegarde automatique active' : ''} — gardez cette page ouverte</span>}
      </div>

      {error && <div className="error-box" role="alert"><span>{error}</span></div>}
      {notice && !error && <div className="rec-notice" role="status"><Check size={13} /> {notice}</div>}

      {items.length > 0 && (
        <div className="rec-list" data-testid="list-recordings">
          {items.map((item) => (
            <RecordingRow
              key={item.id}
              recording={item}
              busy={busy || recording}
              analyzing={analyzingId === item.id}
              onAnalyze={() => onAnalyze(new File([item.blob], item.name, { type: item.mimeType }), item.id, item.title, item.context, item.template)}
              onDelete={() => void remove(item)}
              onRename={() => void rename(item)}
              onTemplateChange={(value) => void changeTemplate(item, value)}
            />
          ))}
        </div>
      )}
    </section>
  );
}
