# Vulnérabilités Wazuh dans MaintenanceBoard

La page **Vulnérabilités** est accessible aux techniciens et administrateurs. Elle affiche le dernier relevé complet de l’indexeur Wazuh. Employez un seul collecteur par instance MaintenanceBoard et ciblez un index ou un périmètre stable. Chaque relevé remplace le précédent. La page indique un relevé ancien après 36 heures. La disparition d'une CVE du relevé ne constitue pas une confirmation de correction.

## Mettre en service

1. Déployer la version de MaintenanceBoard incluant les nouvelles tables Prisma. Pour un déploiement PostgreSQL utilisant les migrations SQL du dépôt, appliquer `prisma/postgresql-migrations/20261207_vulnerabilities.sql`.
2. Créer un compte indexeur Wazuh en lecture seule sur `wazuh-states-vulnerabilities-*`, avec les permissions de recherche et de pagination scroll nécessaires. Installer le collecteur sur un hôte Docker qui peut joindre l'indexeur par son nom TLS et MaintenanceBoard en HTTPS. Docker n’a aucun port à publier.
3. Générer un jeton aléatoire avec `openssl rand -hex 32`. Définir `WAZUH_COLLECTOR_TOKEN` côté MaintenanceBoard et côté collecteur, puis redémarrer MaintenanceBoard pour prendre en compte la variable.
4. Construire l’image depuis la racine du dépôt avec `docker build -t maintenanceboard-wazuh-collector scripts/wazuh-collector`. Préparer les fichiers suivants sur l’hôte du collecteur. Restreindre l’accès au fichier d’environnement, qui contient les identifiants.

```dotenv
WAZUH_INDEXER_URL=https://indexeur-wazuh.exemple.lan:9200
WAZUH_INDEXER_USER=maintenanceboard-reader
WAZUH_INDEXER_PASSWORD=À_REMPLACER
WAZUH_CA_FILE=/config/indexer-ca.pem
WAZUH_COLLECTOR_CONFIG=/config/context.json
MAINTENANCEBOARD_URL=https://maintenanceboard.beaupeyrat.com
WAZUH_COLLECTOR_TOKEN=À_REMPLACER
```

Placer le fichier d’environnement dans `/opt/wazuh-collector/collector.env`, le certificat de l’autorité dans `/opt/wazuh-collector/config/indexer-ca.pem` et une copie de `context.example.json` dans `/opt/wazuh-collector/config/context.json`. Les fichiers montés dans `/config` doivent être lisibles par l’utilisateur non privilégié du conteneur. Si MaintenanceBoard utilise une autorité privée, monter aussi son certificat dans ce dossier puis renseigner `MAINTENANCEBOARD_CA_FILE`.

```sh
docker run --rm --env-file /opt/wazuh-collector/collector.env \
  -v /opt/wazuh-collector/config:/config:ro maintenanceboard-wazuh-collector
```

Une fois le premier relevé visible dans MaintenanceBoard, programmer cette commande sur l’hôte Docker, par exemple tous les jours à 06 h avec cron.

```cron
0 6 * * * /usr/bin/docker run --rm --env-file /opt/wazuh-collector/collector.env -v /opt/wazuh-collector/config:/config:ro maintenanceboard-wazuh-collector
```

Pour un import manuel sur une machine disposant de Python 3.10 ou plus récent, lancer `python collect.py --output releve-wazuh.json` avec les variables Wazuh exportées, puis importer ce fichier depuis la page. Ajouter `--offline` pour désactiver les flux publics. Le fichier contient l’inventaire des vulnérabilités et les noms d’équipements. Le corps d’un relevé est limité à 10 Mio et 60 000 constats. Ajuster la limite du reverse proxy sur cette route si nécessaire.

## Renseigner le contexte et les correctifs

- **Site, VLAN, exposition et actif critique.** L’identité est `<nom du cluster>/<id de l’agent>` lorsque le nom du cluster figure dans le relevé Wazuh, sinon l’identifiant d’agent seul. Le contexte est facultatif. Utiliser `internet` pour un actif exposé, `interne` pour un actif accessible dans le SI et `restreint` pour un actif dont l’accès est restreint.
- **Windows.** Ajouter `msrcProductId` dans le contexte des machines concernées avec l’identifiant exact du produit dans `ProductTree.FullProductName` du document CVRF Microsoft. Le collecteur recherche les documents correspondant aux 12 mois de publication distincts les plus récents des CVE concernées. On peut ajouter des documents précis dans `msrcMonths`, par exemple `["2026-Nov"]`. Une KB est indiquée si le produit et la branche de build correspondent, si la révision installée est inférieure au build corrigé et si le résultat est sans ambiguïté. La KB affichée est le correctif identifié par MSRC. Windows Update peut proposer une mise à jour cumulative plus récente qui l’inclut.
- **Debian.** Le collecteur recherche la première version corrigée publiée par Debian pour la branche détectée. Pour un paquet binaire qui porte un autre nom que son paquet source, utiliser `debianSourcePackages` si l’indexeur ne renseigne pas ce dernier.
- **Priorité.** Le classement combine exploitation connue (CISA KEV), CVSS, EPSS et contexte. Le vecteur réseau entre dans le classement lorsqu’il est présent dans le relevé Wazuh. La carte affiche la priorité la plus élevée de l’action, y compris quand un filtre masque certains équipements. L’accès aux flux publics se fait par téléchargement de fichiers ou de documents mensuels, sans transmettre l’inventaire des machines à ces fournisseurs.
