<p align="center">
  <img src="./assets/sl-code-logo.png" width="80" height="80" alt="SL Code logo" />
</p>

<h1 align="center">SL Code</h1>

<p align="center">Une plateforme d'agents de code pour les équipes, fork de <a href="https://github.com/pingdotgg/t3code">T3 Code</a>.</p>

<p align="center">
  <a href="https://github.com/SL-Services/SL-code/releases"><strong>Télécharger</strong></a> ·
  <a href="./apps/hub/README.md">Hub</a> ·
  <a href="./docs/README.md">Docs</a>
</p>

SL Code lance les agents de code sur votre machine, dans une interface unique, et y ajoute ce qui manque à une équipe : un contexte partagé, un Hub central, la délégation de tâches entre collègues et la revue automatique des pull requests.

Projet non officiel : il n'est ni affilié ni approuvé par T3 Tools, Inc. (voir [Marques et forks](#marques-et-forks)).

## Ce que SL Code ajoute

- **Abonnement Claude Code.** Le fournisseur pilote votre `claude` déjà connecté, sans clé d'API : les variables `ANTHROPIC_API_KEY` et `ANTHROPIC_AUTH_TOKEN` sont neutralisées pour le processus.
- **Double contexte.** Un contexte **partagé** versionné dans le dépôt (`.t3/context/shared`) et un contexte **personnel** propre à chacun (`~/.t3/context/<projet>`), assemblés et injectés dans chaque session. Le contexte personnel n'est jamais transmis aux tâches déléguées par un collègue.
- **Hub d'équipe.** Connexion avec l'organisation GitHub, membres et rôles, projets, politiques et skills (`SKILL.md`) synchronisés vers `~/.claude/skills/`. Voir [apps/hub](./apps/hub/README.md).
- **Q&A et délégation.** Un membre interroge l'agent d'un collègue ou lui délègue une tâche via le relais WebSocket du Hub. Le panneau latéral (« Déléguer à un collègue ») envoie la tâche ou la question et suit son état, sa sortie en direct, sa réponse et sa branche. Le destinataire accepte ou refuse (Réglages > Environnements, carte « Demandes d'équipe », et notification), ou laisse la politique de l'organisation répondre. La tâche s'exécute dans un worktree git isolé `agent-task/<id>`.
- **Routage par expertise.** Chaque nœud rapporte les dossiers sur lesquels son utilisateur a commité ; le Hub propose le bon interlocuteur pour un chemin donné.
- **Revue de PR/MR automatique.** Un webhook GitHub ou GitLab déclenche la revue par l'agent d'un membre, qui publie son avis sur la PR.
- **Alerte de mise à jour amont.** Au lancement, l'application signale quand une nouvelle version de T3 Code est publiée.

## Installer

Les installateurs (macOS `.dmg`, Windows `.exe`) sont publiés sur les [Releases](https://github.com/SL-Services/SL-code/releases). Ils ne sont pas signés : macOS et Windows demanderont une confirmation au premier lancement.

Pour construire depuis les sources, suivez le [runbook de développement](./docs/operations/00_development.md#first-checkout), puis :

```bash
vp i
vp run dev
```

SL Code a besoin d'un agent installé et connecté, par exemple [Claude Code](https://claude.com/product/claude-code) (`claude auth login`). Les [étapes par fournisseur](./docs/user/install.md#providers) sont héritées de T3 Code.

## Brancher une machine au Hub

Lancez le Hub ([apps/hub](./apps/hub/README.md)), puis démarrez le serveur local avec :

| Variable         | Rôle                                                           |
| ---------------- | -------------------------------------------------------------- |
| `SL_HUB_URL`     | URL du Hub                                                     |
| `SL_HUB_TOKEN`   | jeton de session du membre                                     |
| `SL_HUB_ORG`     | organisation (skills, rapport d'expertise)                     |
| `SL_HUB_PROJECT` | projet dont les skills sont aussi synchronisés (optionnel)     |
| `SL_HUB_REPOS`   | JSON `{"projet": "/chemin/du/checkout"}` pour tâches et revues |

## Publier une version

Pousser un tag `v*` lance [`sl-release.yml`](./.github/workflows/sl-release.yml), qui construit Windows et macOS et crée la release GitHub.

## Suivre T3 Code (amont)

```bash
git remote add upstream https://github.com/pingdotgg/t3code.git   # une seule fois
git fetch upstream
git merge upstream/main
```

Résolvez les conflits, puis poussez un nouveau tag pour publier la mise à jour.

## Documentation

La documentation utilisateur et technique vient de T3 Code et reste valable pour le socle :

- [Installation et premier lancement](./docs/user/install.md)
- [Accès distant](./docs/user/remote-access.md)
- [Modes de permission](./docs/user/permission-modes.md)
- [Contrôle de source](./docs/user/source-control.md)
- [Architecture](./docs/internals/01_architecture.md)

[Toute la documentation](./docs/README.md).

## Licence

Le code source de ce dépôt est sous [licence MIT](./LICENSE).

## Marques et forks

La licence MIT s'applique **uniquement au code source**. Elle n'accorde aucun droit sur les marques, l'image de marque ou l'habillage de T3 Tools, Inc., dont le nom **T3 Code**, son logotype, ses logos et ses icônes d'application.

SL Code est un projet indépendant. Il n'est ni officiel, ni affilié à T3 Tools, Inc., ni approuvé par elle. Voir [TRADEMARK.md](./TRADEMARK.md) pour la politique complète.
