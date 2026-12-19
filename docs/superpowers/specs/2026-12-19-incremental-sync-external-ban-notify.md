# Spec — Sync incrémentale des décisions + notifications des bans externes

## Contexte (vérifié sur l'instance live, 2026-12-19)

- PermaBan sonde l'API Web UI CrowdSec à chaque cycle. Les **alertes** sont déjà incrémentales (`since_ts`) ; le flux **decisions** est re-téléchargé **en entier** chaque cycle (~220 000 lignes, ~1090 pages, ~9 min) car ce build du Web UI ignore tous les filtres serveur (id_min, created_min, date_min — prouvés ignorés).
- **Mais** : la liste des décisions est toujours triée de la plus récente à la plus ancienne, et les **IDs sont strictement décroissants d'une page à l'autre** (vérifié live : page1.min 32026208 > page2.max 32026203, chaque page strictement décroissante, `created_at` aligné). Un **early-stop client sur un watermark d'ID** est donc sûr.
- ~99 % des décisions sont les propres bans de blocklist de PermaBan (scénario `Permaban/blocklist30d`, ~184/jour). Les bans natifs CrowdSec (`crowdsecurity/…`) + les bans manuels Web UI sont rares (~2 sur 8,6 jours).
- Scénarios live : règles `Permaban/recidivist`, blocklist `Permaban/blocklist30d`.

## Objectif

1. **Notifier sur Discord** chaque ban émis par CrowdSec ou par un humain — c.-à-d. toute nouvelle décision de ban que PermaBan n'a pas émise elle-même. **Un message par ban**, 🟠 (< 90 jours) / 🔴 (≥ 90 jours).
2. **Arrêter de re-télécharger toutes les décisions** chaque cycle : utiliser le store local comme cache et ne télécharger que le delta.

## Design

### A. Sync incrémentale des décisions

- `since.decisions` devient un **watermark numérique = ID max de décision** (auparavant : chaîne ISO jamais exploitée). Persisté dans `state.json` (réutilise la plomberie `since` existante : save + load + reprise après redémarrage).
- `CrowdSecSource.fetchEvents` : si `since.decisions` est un nombre fini → pagine les décisions de la plus récente à la plus ancienne, ne garde que les lignes `id > watermark`, **s'arrête à la première page dont l'ID min ≤ watermark** (tout l'older est déjà détenu). Si null / invalide → fetch complet (baseline / resync), watermark = ID max.
- Renvoie `watermarks.decisions` = nouvel ID max (nombre). Le pipeline l'adopte (adoption numéricamente compatible).
- **Expiration locale** : `activeDecisions()` (+ `topCountries`) considèrent une décision expirée dès que `now > expiresAt`, en plus du flag `expired` stocké — la vue Banned reste exacte entre deux syncs sans re-fetch.
- **Gating de la sync de vivacité** : `markInvisibleDecisionsExpired` (détecte les suppressions côté serveur) ne tourne **que sur les cycles à fetch complet** — il faut l'ensemble complet des IDs live. Les cycles incrémentaux l'skippent.
- **Resync complète périodique** (filet de sécurité) : toutes les `FULL_SYNC_HOURS = 24`, fetch complet (watermark ignoré), sync de vivacité, re-baseline. Rattrape les unbans manuels, les extensions de durée et toute anomalie d'ordre d'ID. La plupart des cycles ne coûtent ~1 page.
- **Baseline** : premier cycle (watermark null) = fetch complet, fixe le watermark, ne notifie rien.

### B. Notifications des bans externes

- **Détection** : uniquement sur les **cycles incrémentaux (non-complets)**, parmi les décisions de ban fetchées (`type=ban`, `action≠unban`), celles dont le `scénario` n'appartient **pas** à l'ensemble propre de PermaBan (`s.banScenario` + le `banScenario` de chaque blocklist) sont externes → notification.
- **Un message Discord par ban** : `🟠 1.2.3.4 — crowdsecurity/http-path-traversal-probing — 4h — US` (emoji via `banEmoji(duration)` existant ; `duration` désormais porté par les lignes de décision).
- **Valve de regroupement** : si **> 20** bans externes en un cycle (ex. après une longue panne), **un message groupé** au lieu de 20+.
- Titre : `PermaBan — CrowdSec ban`. Les cycles baseline/complets ne notifient jamais. Les bans émis par PermaBan sont exclus (les règles sont déjà notifiées via le chemin auto-ban ; les blocklists restent silencieuses).
- `mapDecision` + `normalizeEvent` doivent porter `detail.duration` (requis par `banEmoji`).

## Limites (acceptées)

- Un ban levé **manuellement côté serveur** reste « banni » dans la vue PermaBan jusqu'à la prochaine resync (≤ 24 h). L'application du ban côté CrowdSec est immédiate ; seul l'affichage PermaBan lag.
- Les notifications viennent uniquement du delta incrémental ; une décision apparant avec un ID sous le watermark (anomalie d'ordre) est rattrapée à la resync suivante, pas notifiée en direct.
- Les bans émis via le `/api/ban` de PermaBan (UI PermaBan) restent silencieux (journal d'activité) — inchangé.
- **SQLite écarté** : le goulot est le paging réseau, pas le stockage ; contrainte Node 20 + zéro dépendance npm.

## Contraintes

- Node ≥ 18, **zéro dépendance npm** (règle existante).
- **TDD** : tout changement de comportement atterrit avec un test d'abord.
- Aucun changement à la sync des alertes (déjà incrémentale).
- Suite de tests : `node --test tests/` depuis la racine du repo (116 verts avant changement).