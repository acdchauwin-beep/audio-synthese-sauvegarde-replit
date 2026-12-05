import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { KeyRound, LockKeyhole } from 'lucide-react';
import { AUTH_REQUIRED_EVENT, checkCredentials, hasCredentials, storeCredentials, type AuthKind } from '@/lib/api';

export function AccessGate({ children }: { children: ReactNode }) {
  const [unlocked, setUnlocked] = useState(hasCredentials);
  const [kind, setKind] = useState<AuthKind>('code');
  const [value, setValue] = useState('');
  const [error, setError] = useState('');
  const [checking, setChecking] = useState(false);

  useEffect(() => {
    const lock = () => {
      setUnlocked(false);
      setError('');
    };
    window.addEventListener(AUTH_REQUIRED_EVENT, lock);
    return () => window.removeEventListener(AUTH_REQUIRED_EVENT, lock);
  }, []);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = value.trim();
    if (!trimmed || checking) return;
    setChecking(true);
    setError('');
    const check = await checkCredentials(kind, trimmed);
    setChecking(false);
    if (check.ok) {
      storeCredentials(kind, trimmed);
      setValue('');
      setUnlocked(true);
    } else {
      setError(check.message);
    }
  };

  if (unlocked) return <>{children}</>;

  return (
    <main className="gate-page">
      <form className="panel gate-card" onSubmit={(event) => void submit(event)} data-testid="form-access">
        {kind === 'code' ? <LockKeyhole size={26} /> : <KeyRound size={26} />}
        <h1 className="panel-title">{kind === 'code' ? 'Accès protégé' : 'Votre clé Gemini'}</h1>
        <div className="gate-tabs" role="tablist">
          <button type="button" role="tab" aria-selected={kind === 'code'} className={`chip${kind === 'code' ? ' active' : ''}`} onClick={() => { setKind('code'); setError(''); setValue(''); }}>
            J’ai un code d’accès
          </button>
          <button type="button" role="tab" aria-selected={kind === 'key'} className={`chip${kind === 'key' ? ' active' : ''}`} onClick={() => { setKind('key'); setError(''); setValue(''); }} data-testid="tab-own-key">
            Ma propre clé Gemini
          </button>
        </div>
        <p className="panel-subtitle">
          {kind === 'code'
            ? 'Saisissez le code d’accès fourni par le propriétaire de l’application.'
            : 'Les analyses utiliseront votre clé Gemini personnelle (et son quota). Créez-la gratuitement sur Google AI Studio (aistudio.google.com/apikey). Elle reste enregistrée sur cet appareil et n’est envoyée au serveur que pour appeler Gemini : elle n’est jamais conservée.'}
        </p>
        <input
          className="rec-title-input"
          type="password"
          autoComplete={kind === 'code' ? 'current-password' : 'off'}
          value={value}
          onChange={(event) => setValue(event.target.value)}
          placeholder={kind === 'code' ? 'Code d’accès' : 'Clé Gemini (commence souvent par AIza…)'}
          data-testid="input-access-code"
        />
        {error && <div className="error-box" role="alert"><span>{error}</span></div>}
        <button className="primary-button" type="submit" disabled={!value.trim() || checking} data-testid="button-access-submit">
          {checking ? 'Vérification…' : 'Entrer'}
        </button>
      </form>
    </main>
  );
}
