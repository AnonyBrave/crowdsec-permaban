# Dashboard drag & drop — affordances + live-reorder animation (design)

Date: 2026-12-26 · Scope: `public/app.js` (`wireCardDrag`), `public/style.css`, tests guard · Suite de la réorganisation de layout (fusionnée `24718d7`).

## Intent & why

Le drag & drop des cartes dashboard (KPI + graphiques) existe mais est invisible : curseur flèche, aucune poignée, et la carte ne bouge pas pendant le drag (l'ordre ne change qu'au relâchement). L'utilisateur ne l'a pas trouvé. Objectif : le rendre évident et satisfaisant — affordances visuelles + animation qui suit le curseur avec réarrangement en direct des cartes voisines (style Notion).

## Goals / non-goals

- **Goal 1 — affordances:** `cursor:grab` sur les cartes draggables, poignée ⠿ visible au survol (haut-droite), `cursor:grabbing` pendant le drag. Les `a`/`button` dans les cartes gardent leur comportement (pas de drag, clic normal).
- **Goal 2 — suivi du curseur:** dès le seuil de 4px dépassé, la carte saisie se soulève (ombre renforcée + scale ~1.02) et suit le curseur (translate) pixel par pixel.
- **Goal 3 — espace en direct (Plan B):** pendant le drag, quand le pointeur franchit le midpoint horizontal d'une carte sœur, les cartes se réarrangent en direct (la carte saisie garde sa position浮动 au-dessus), avec une transition ~160 ms sur les cartes voisines (FLIP : transform inverse puis transition vers la nouvelle place).
- **Goal 4 — drop fluide:** au relâchement, la carte saisie se pose dans son nouveau slot (transition du translate vers la position finale) et l'ordre est persisté (`setDashboardOrder`, inchangé).
- **Non-goal:** réordonnancement vertical multi-lignes (le grid est une rangée en desktop ; le midpoint horizontal existant suffit), drag des colonnes de grille (déjà livré, hors scope), animations au-delà du réordonnancement.

## Contraintes

- Vanilla JS/CSS, zéro dépendance npm (règle du repo).
- Le réordonnancement move des nœuds DOM existants (`appendChild`), pas de re-render → FLIP trivial.
- Les tests du repo sont structurels (guard tests sur le contenu des fichiers) → ajouter des guards pour les nouvelles constantes/classes.
- Déploiement : commit → push → CI → redéploiement TrueNAS, avec review subagent avant push (routine établie).

## Approches

- **A — suivi + snap (écarté):** la carte suit le curseur, l'ordre ne change qu'au drop. Moins de code, mais l'utilisateur a explicitement choisi B (espace en direct).
- **B — suivi + espace en direct (retenu):** réordonnancement live au franchissement de midpoints + FLIP. Plus de code (détection de midpoint en `pointermove`, repositionnement des sœurs, FLIP), bénéfice UX net : on voit où la carte va atterrir.

Décisions de how (miennes) :
- **FLIP maison, pas de lib:** mesurer les rects des sœurs avant/après le reordonnancement, appliquer `transform: translate(inverse)` puis transition vers 0. ~20 lignes, zéro dépendance.
- **Carte saisie:** `position:relative; z-index` + `transform: translate(dx,dy)` pendant le drag (pas de `position:fixed` — le grid suffit, le translate est relatif au slot).
- **Seuil 4px** inchangé (horizontal, comme aujourd'hui) ; une fois `moved`, le drag est actif.
- **Poignée:** pseudo-élément CSS `::after` (glyphe ⠿) — pas de changement HTML, survit aux re-rendus.
- **Point capture** déjà en place (fix wave) → le drag survit hors du conteneur.

## Ce qui reste au builder

- Brancher la détection de midpoint dans `pointermove` (réutiliser la logique de drop existante), appeler un `reorderLive` qui bouge les nœuds + FLIP.
- Gérer `pointercancel` / relâchement hors host (déjà couvert par le capture) : remise à zéro des transforms.
- Guards tests : `cursor:grab`, poignée, classes `.dragging`/`.drag-ghost`, FLIP dans app.js.
- Vérification navigateur (drag réel, ordre persisté, reset layout intact) + review subagent avant push.