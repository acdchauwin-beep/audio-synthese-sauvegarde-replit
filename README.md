# Audio Synthèse

Application qui enregistre ou reçoit un fichier audio, le transcrit et en fait une synthèse avec Gemini
(modèles de synthèse, historique sur l'appareil, export Word/PDF, installation sur l'écran d'accueil).

Ce dossier est la **version complète d'origine** (site + serveur), telle qu'elle tournait sur Replit.

## Contenu
- `artifacts/audio-synthese/` : le site (React + Vite). C'est ce que l'on voit sur le téléphone.
- `artifacts/api-server/` : le serveur (Express) qui parle à Gemini et reçoit les gros fichiers.
- `lib/` : définitions partagées entre le site et le serveur.
- `pnpm-lock.yaml` : versions exactes des composants (ne pas supprimer).

## Secrets du serveur (variables d'environnement)
- `GEMINI_API_KEY` : votre clé Gemini (Google AI Studio).
- `ACCESS_CODE` : le code d'accès du propriétaire.
- `GUEST_KEYS=off` (facultatif) : refuse les clés Gemini personnelles des invités.
Ne mettez jamais ces valeurs dans le code ni sur GitHub.

## Lancer en local (avec Node 20+ et pnpm)
```
pnpm install
# serveur
PORT=8080 ACCESS_CODE=monCode GEMINI_API_KEY=... pnpm --filter @workspace/api-server run dev
# site
PORT=5173 BASE_PATH=/ pnpm --filter @workspace/audio-synthese run dev
```
