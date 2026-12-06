# SL Code Hub

Serveur central des équipes : connexion GitHub, organisations, projets, skills partagés, relais entre les agents locaux (Q&A, délégation) et revue automatique des PR/MR.

## Lancer

```bash
docker run -d --name slcode-pg -e POSTGRES_PASSWORD=dev -p 55432:5432 postgres:17
DATABASE_URL=postgres://postgres:dev@localhost:55432/postgres PORT=8787 node apps/hub/src/main.ts
```

Les migrations (`migrations/*.sql`) s'appliquent au démarrage.

### Sur le tailnet de l'équipe

`sh apps/hub/start-tailnet.sh` (à la racine du dépôt) lance Postgres dans Docker puis le Hub sur le port 8787. Les membres connectés au VPN Tailscale l'atteignent à `http://<machine>:8787`, où `<machine>` est le nom MagicDNS de l'hôte (`tailscale status`). Le dépôt est public : partagez cette adresse en dehors, chacun la saisit une fois dans l'application. Le Hub écoute sur toutes les interfaces : n'ouvrez pas ce port hors du tailnet.

## Connexion

On entre avec son compte GitHub et son statut dans l'organisation GitHub. Rien à créer chez GitHub, rien à coller.

1. Le serveur local prend le jeton GitHub de la machine : `GH_TOKEN` ou `GITHUB_TOKEN`, sinon `gh auth token`.
2. Il l'envoie une fois au Hub : `POST /v1/auth/github {"token": "...", "org": "mon-org"}`. Ni lui ni le Hub ne le gardent.
3. Le Hub demande à GitHub qui c'est et son statut dans `org` :
   - pas membre actif : 403 ;
   - organisation absente du Hub : un admin GitHub l'ajoute, un membre reçoit 403 ;
   - sinon son rôle (`admin` ou `member`) est mis à jour et le Hub rend un jeton de session (30 jours).
4. Le serveur local garde ce jeton de session. Sans GitHub sur la machine, il garde la session déjà enregistrée pour ce Hub.

Le jeton doit lire l'appartenance : `gh auth login` le fait par défaut (`read:org`), un jeton à granularité fine demande `Members: read`. Un départ de l'organisation GitHub bloque la reconnexion ; `POST /v1/orgs/:org/sync` (admin, `{"githubToken": "..."}`) retire aussi l'accès tout de suite.

## Démarrage rapide

1. Se connecter (voir Connexion) : le premier admin GitHub ajoute ainsi l'organisation.
2. Créer un projet : `POST /v1/orgs/:org/projects {"name": "web"}`.

Toutes les routes suivantes demandent `Authorization: Bearer <jeton de session>`.

## Ce que fait le Hub

| Besoin              | Routes                                                                                                                                                                                                                                               |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Skills (`SKILL.md`) | `PUT /v1/orgs/:org/skills/:nom` (admin), `PUT /v1/orgs/:org/projects/:p/skills/:nom`, `GET /v1/orgs/:org/skills?project=`                                                                                                                            |
| Politiques          | `PUT /v1/orgs/:org/policy {peer?, qa, delegation: deny\|ask\|auto, control: deny\|ask\|auto, controlProjects, hideGlobs?}`                                                                                                                           |
| Q&A et délégation   | `POST /v1/orgs/:org/tasks {to, kind: qa\|delegate\|control, prompt, project, session?}`, `POST /v1/tasks/:id/respond {accept}`, `POST /v1/tasks/:id/cancel`, `GET /v1/tasks/:id`, `GET /v1/orgs/:org/tasks` (historique), `GET /v1/orgs/:org/policy` |
| Relais temps réel   | WebSocket `/v1/ws`, première trame `{"auth": "<jeton>"}`                                                                                                                                                                                             |
| Revue de PR/MR      | `PUT /v1/orgs/:org/projects/:p/review {provider: github\|gitlab, reviewer?, autoApprove?}` renvoie l'URL et le secret du webhook à enregistrer sur le forge                                                                                          |
| Expertise           | `PUT /v1/orgs/:org/projects/:p/expertise` (rapporté par chaque nœud), `GET /v1/orgs/:org/projects/:p/experts?path=`                                                                                                                                  |

## Côté machine d'un membre

Le serveur T3 Code local se connecte au Hub si ces variables sont définies :

| Variable         | Rôle                                                                            |
| ---------------- | ------------------------------------------------------------------------------- |
| `SL_HUB_URL`     | URL du Hub                                                                      |
| `SL_HUB_TOKEN`   | jeton de session du membre                                                      |
| `SL_HUB_ORG`     | organisation (skills, rapport d'expertise)                                      |
| `SL_HUB_PROJECT` | projet dont les skills sont aussi synchronisés (optionnel)                      |
| `SL_HUB_REPOS`   | JSON `{"projet": "/chemin/du/checkout"}` pour exécuter les tâches et les revues |

Les skills du Hub arrivent dans `~/.claude/skills/hub--<nom>/`.

Se connecter au Hub depuis l'application déclare aussi à Claude Code (`~/.claude/settings.json`) la marketplace de l'organisation, le dépôt `github.com/<org>/sl-plugins`, et active son plugin `sl` : skills, agents et MCP communs, mis à jour automatiquement. Se déconnecter les retire ; `claude plugin disable sl@sl-plugins` coupe le plugin sans quitter le Hub. Les tâches déléguées s'exécutent dans un worktree `agent-task/<id>` créé à côté du dépôt.

## Limites connues

- Les skills se listent et se publient depuis le panneau latéral, bouton « Skills d'équipe » (nécessite `SL_HUB_ORG` ; les skills d'organisation demandent d'être admin). Les collègues les reçoivent à la prochaine synchronisation, toutes les 5 minutes.
- L'envoi et le suivi des tâches se font dans le panneau latéral, entrée « Déléguer à un collègue » (nécessite `SL_HUB_ORG`). Les tâches envoyées ne sont suivies que jusqu'au redémarrage du serveur local.
- Les offres de délégation s'acceptent dans l'application web (Réglages > Environnements, carte « Demandes d'équipe », et notification) ou via `POST /v1/tasks/:id/respond`. Pas encore sur mobile.
- Le secret des webhooks est stocké en clair (la vérification de signature en a besoin).
- Aucun test contre un vrai GitHub ou GitLab : les webhooks sont testés avec des événements simulés.

## Prise de contrôle

`kind: control` fait travailler l'agent d'un collègue **dans son propre checkout** (sans worktree), pour un seul projet. Trois garde-fous cumulés :

- le propriétaire règle `control` (`deny`, `ask` : il valide chaque instruction, `auto`) et `controlProjects` (obligatoire) dans Réglages > Environnements, carte « Accès des collègues » ;
- la machine du propriétaire doit aussi lister le projet dans `SL_HUB_CONTROL_PROJECTS` et dans `SL_HUB_REPOS` : la politique du Hub seule ne suffit jamais ;
- le propriétaire (comme l'émetteur) peut arrêter la tâche à tout moment (`cancel`), ce qui tue le processus de l'agent.

Les instructions d'une même `session` reprennent la même conversation de l'agent. L'exécution tourne dans le serveur local, donc continue écran verrouillé ; en mode `ask`, elle attend la validation du propriétaire. Les fichiers secrets (`hideGlobs`) sont interdits en lecture et en écriture. Ce n'est pas un bac à sable : l'agent peut lancer des commandes comme le propriétaire, n'activez `auto` que pour des collègues de confiance. Chaque instruction est conservée dans l'historique du Hub.

## Piloter depuis Discord

Le serveur local peut se brancher à un bot Discord (aucune dépendance, connexion sortante uniquement). Tout se règle dans l'application : **Réglages > Environnements > Discord** (jeton, vos identifiants autorisés, salon et serveur facultatifs, puis « Enregistrer et connecter »). Le jeton est gardé dans le magasin de secrets du serveur et ne revient jamais à l'écran. Changer la configuration relance le bot, « Déconnecter » l'arrête. Pour un serveur sans interface, les variables d'environnement restent possibles :

| Variable             | Rôle                                                                                   |
| -------------------- | -------------------------------------------------------------------------------------- |
| `SL_DISCORD_TOKEN`   | jeton du bot (portail développeurs Discord, aucun intent privilégié requis)            |
| `SL_DISCORD_ALLOWED` | identifiants Discord autorisés à commander, séparés par des virgules (obligatoire)     |
| `SL_DISCORD_CHANNEL` | salon des notifications (par défaut : message privé au premier identifiant autorisé)   |
| `SL_DISCORD_GUILD`   | serveur où enregistrer les commandes tout de suite (sinon globales, parfois plus lent) |

Sans `SL_DISCORD_ALLOWED`, rien ne démarre. Invitez le bot avec le scope `applications.commands` (et `bot` pour écrire dans un salon). Commandes : `/delegate`, `/control`, `/ask`, `/stop`, `/tasks`. Les demandes en attente arrivent avec les boutons **Accept** et **Refuse**, et chaque tâche envoyée est suivie dans le salon. Les politiques du Hub s'appliquent comme dans l'application ; le Vault n'est jamais exposé à Discord.

## Brancher l'application au Hub

Dans l'application : **Réglages > Environnements > Team Hub**. Renseignez l'adresse du Hub, l'organisation GitHub (la connexion utilise le compte GitHub de la machine, voir Connexion), vos checkouts locaux (`projet=/chemin`) et, si vous l'acceptez, les projets que des collègues peuvent prendre en main. L'enregistrement s'applique tout de suite : relais, synchronisation des skills et demandes suivent, sans redémarrage. Le jeton de session est gardé dans le magasin de secrets du serveur. Tant que le Hub n'est pas connecté, le panneau latéral affiche « Connect your team Hub », qui mène à ce réglage. Les variables `SL_HUB_*` restent possibles pour un serveur sans interface.
