// Modèles de synthèse proposés avant l'analyse (la structure de la synthèse détaillée change).

export const TEMPLATES = [
  { id: 'standard', label: 'Plan détaillé', hint: 'Sections et sous-points, adapté à tout enregistrement' },
  { id: 'reunion', label: 'Compte rendu de réunion', hint: 'Points abordés, décisions, prochaines étapes' },
  { id: 'cours', label: 'Cours ou formation', hint: 'Notions clés, définitions, à réviser' },
  { id: 'entretien', label: 'Entretien ou visite', hint: 'Déroulé, constats, attentes, suites à donner' },
  { id: 'court', label: 'Résumé express', hint: 'Une page, l’essentiel seulement' },
] as const;

export const DEFAULT_TEMPLATE = 'standard';
const KEY = 'audio-synthese-template';

export function isTemplateId(value: unknown): value is (typeof TEMPLATES)[number]['id'] {
  return TEMPLATES.some((template) => template.id === value);
}

export function templateLabel(id?: string): string {
  return TEMPLATES.find((template) => template.id === id)?.label ?? TEMPLATES[0].label;
}

// Dernier modèle choisi, repris par défaut la fois suivante.
export function loadTemplate(): string {
  try {
    const value = localStorage.getItem(KEY);
    return isTemplateId(value) ? value : DEFAULT_TEMPLATE;
  } catch {
    return DEFAULT_TEMPLATE;
  }
}

export function saveTemplate(id: string) {
  try {
    localStorage.setItem(KEY, id);
  } catch {
    // sans importance
  }
}
