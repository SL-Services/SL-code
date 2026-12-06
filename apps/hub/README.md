# SL Code Hub

Serveur central des équipes : connexion GitHub, organisations, projets, skills partagés, liaison des machines des membres et revue automatique des PR/MR.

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

| Besoin              | Routes                                                                                                                                                                                                   |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Skills (`SKILL.md`) | `PUT /v1/orgs/:org/skills/:nom` (admin), `PUT /v1/orgs/:org/projects/:p/skills/:nom`, `GET /v1/orgs/:org/skills?project=`                                                                                |
| Politiques          | `PUT /v1/orgs/:org/policy {peer?, delegation: deny\|ask\|auto}` : qui peut lier sa machine (`deny` refuse, sinon lien supervisé), `GET /v1/orgs/:org/policy`                                             |
| Liaison             | `POST /v1/orgs/:org/links {to}` : le Hub demande un code de liaison au serveur du collègue (en ligne, délégation non refusée) et le transmet sans le garder ; ce serveur répond par `POST /v1/links/:id` |
| Relais temps réel   | WebSocket `/v1/ws`, première trame `{"auth": "<jeton>"}`                                                                                                                                                 |
| Revue de PR/MR      | `PUT /v1/orgs/:org/projects/:p/review {provider: github\|gitlab, reviewer?, autoApprove?}` renvoie l'URL et le secret du webhook à enregistrer sur le forge                                              |
| Expertise           | `PUT /v1/orgs/:org/projects/:p/expertise` (rapporté par chaque nœud), `GET /v1/orgs/:org/projects/:p/experts?path=`                                                                                      |

## Côté machine d'un membre

Le serveur T3 Code local se connecte au Hub si ces variables sont définies :

| Variable         | Rôle                                                                    |
| ---------------- | ----------------------------------------------------------------------- |
| `SL_HUB_URL`     | URL du Hub                                                              |
| `SL_HUB_TOKEN`   | jeton de session du membre                                              |
| `SL_HUB_ORG`     | organisation (skills, rapport d'expertise)                              |
| `SL_HUB_PROJECT` | projet dont les skills sont aussi synchronisés (optionnel)              |
| `SL_HUB_REPOS`   | JSON `{"projet": "/chemin/du/checkout"}` pour les revues et l'expertise |

Les skills du Hub arrivent dans `~/.claude/skills/hub--<nom>/`.

Se connecter au Hub depuis l'application déclare aussi à Claude Code (`~/.claude/settings.json`) la marketplace de l'organisation, le dépôt `github.com/<org>/sl-plugins`, et active son plugin `sl` : skills, agents et MCP communs, mis à jour automatiquement. Se déconnecter les retire ; `claude plugin disable sl@sl-plugins` coupe le plugin sans quitter le Hub.

## Limites connues

- Les skills se listent et se publient depuis le panneau latéral, bouton « Skills d'équipe » (nécessite `SL_HUB_ORG` ; les skills d'organisation demandent d'être admin). Les collègues les reçoivent à la prochaine synchronisation, toutes les 5 minutes.
- Une tâche s'envoie depuis le composeur, menu « Exécuter sur » > Collègues : le Hub fait lier la machine du collègue (lien T3 supervisé), puis la tâche démarre dans son projet du même nom, dans un nouveau worktree. La liste des tâches envoyées (panneau latéral) reste dans le navigateur qui les a envoyées.
- Le secret des webhooks est stocké en clair (la vérification de signature en a besoin).
- Aucun test contre un vrai GitHub ou GitLab : les webhooks sont testés avec des événements simulés.

## Brancher l'application au Hub

Dans l'application : **Réglages > Environnements > Team Hub**. Renseignez l'adresse du Hub, l'organisation GitHub (la connexion utilise le compte GitHub de la machine, voir Connexion), et vos checkouts locaux (`projet=/chemin`). L'enregistrement s'applique tout de suite : relais et synchronisation des skills suivent, sans redémarrage. Le jeton de session est gardé dans le magasin de secrets du serveur. Tant que le Hub n'est pas connecté, le panneau latéral affiche « Connect your team Hub », qui mène à ce réglage. Les variables `SL_HUB_*` restent possibles pour un serveur sans interface.
