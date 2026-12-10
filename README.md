# nextcloud-scimgateway-plugin

[![build](https://img.shields.io/github/actions/workflow/status/ThomasKra/nextcloud-scimgateway-plugin/ci.yml?branch=main&label=build&style=flat-square)](https://github.com/ThomasKra/nextcloud-scimgateway-plugin/actions/workflows/ci.yml?query=branch%3Amain)
[![release](https://img.shields.io/github/actions/workflow/status/ThomasKra/nextcloud-scimgateway-plugin/release.yml?label=release&style=flat-square)](https://github.com/ThomasKra/nextcloud-scimgateway-plugin/actions/workflows/release.yml)
[![latest release](https://img.shields.io/github/v/release/ThomasKra/nextcloud-scimgateway-plugin?style=flat-square&label=release)](https://github.com/ThomasKra/nextcloud-scimgateway-plugin/releases)
[![docker image](https://img.shields.io/badge/ghcr.io-thomaskra%2Fnextcloud--scimgateway--plugin-2496ED?logo=github&style=flat-square)](https://github.com/ThomasKra/nextcloud-scimgateway-plugin/pkgs/container/nextcloud-scimgateway-plugin)

A [SCIM Gateway](https://github.com/JarleElshaug/scimgateway) plugin that provisions
users and groups to **Nextcloud** (v29–v36) through the OCS Provisioning API v1.

It is designed for setups where login is handled by the Nextcloud
[user_oidc](https://apps.nextcloud.com/apps/user_oidc) app (or SAML): SCIM does not
manage passwords or authentication — it creates and maintains the accounts, group
memberships, display names and email addresses that Nextcloud needs for
notifications (shares, activity, Talk/Calendar invites).

## What it does

| SCIM operation | Nextcloud behavior |
| --- | --- |
| Create user | `POST /users` with a random, never-used password (login stays with user_oidc) |
| List / get users | OCS user list + per-user details, honors SCIM `attributes` (skips detail calls when the IdP only wants ids) |
| Modify user | displayName, email, enable/disable via OCS edit/enable/disable endpoints |
| Delete user | **Deactivates** instead of deleting — no data loss, user can be reactivated |
| Create / delete groups | OCS group endpoints, displayName stored next to the gid |
| Group membership | add/remove members; unique filters (`id eq`, `members.value eq`, `group.value eq`) supported |

Failures are classified from the OCS meta (`statuscode` + message) into proper SCIM
status codes (`#404`, `#409`, ...), and create/delete retries from IdPs are treated
idempotently ("already exists" is not an error).

## Requirements

- **Bun** >= 1.2 (the plugin parses OCS XML with the built-in `Bun.XML.parse`;
  Node.js is not supported by this plugin)
- A Nextcloud **admin account and app token**: Nextcloud → *Settings → Security →
  Devices & sessions* → create a new app token for the admin user

## Configuration

`config/plugin-nextcloud.json` has two sections:

- `scimgateway` — gateway core: port, gateway authentication (bearer token via
  `auth.bearerToken`; basic auth is disabled), logging. The IdP (Entra ID, Okta,
  Authentik, ...) authenticates against this.
- `endpoint` — the Nextcloud endpoint: `entity.<name>.connection` (basic auth with
  `username:app-token` against the first configured base URL) and `map`, which
  translates SCIM attribute names to the plugin's Nextcloud fields. `entity."undefined"`
  is the default entity used when the request URL has no tenant segment.

Complete example (as shipped in `config/plugin-nextcloud.json`; secrets, base URL and
log level come from environment variables, see [Docker Compose](#docker-compose)):

```json
{
  "scimgateway": {
    "port": 8887,
    "localhostonly": false,
    "chainingBaseUrl": null,
    "scim": {
      "version": "2.0",
      "skipTypeConvert": false,
      "skipMetaLocation": false,
      "groupMemberOfUser": false,
      "usePutSoftSync": false
    },
    "log": {
      "loglevel": {
        "file": "process.env.SCIMGATEWAY_LOGLEVEL",
        "console": "process.env.SCIMGATEWAY_LOGLEVEL"
      },
      "logDirectory": null,
      "customMasking": null,
      "colorize": true,
      "maxSize": 20,
      "maxFiles": 5
    },
    "auth": {
      "basic": [
        {
          "username": "gwadmin",
          "password": null,
          "readOnly": false,
          "baseEntities": []
        }
      ],
      "bearerToken": [
        {
          "token": "process.env.SCIMGATEWAY_BEARER_TOKEN",
          "readOnly": false,
          "baseEntities": []
        }
      ],
      "bearerJwt": [
        {
          "secret": null,
          "publicKey": null,
          "wellKnownUri": null,
          "azureTenantId": null,
          "options": {
            "issuer": null
          },
          "readOnly": false,
          "baseEntities": []
        }
      ],
      "bearerOAuth": [
        {
          "clientId": null,
          "clientSecret": null,
          "readOnly": false,
          "baseEntities": []
        }
      ],
      "passThrough": {
        "enabled": false,
        "readOnly": false,
        "baseEntities": []
      }
    },
    "certificate": {
      "key": null,
      "cert": null,
      "ca": null,
      "pfx": {
        "bundle": null,
        "password": null
      }
    },
    "ipAllowList": [],
    "email": {
      "auth": {
        "type": "smtp",
        "options": {
          "host": null,
          "port": null,
          "username": null,
          "password": null
        }
      },
      "emailOnError": {
        "enabled": false,
        "from": null,
        "to": null,
        "cc": null,
        "subject": null,
        "sendInterval": 15
      }
    },
    "azureRelay": {
      "enabled": false,
      "connectionUrl": null,
      "apiKey": null
    }
  },
  "endpoint": {
    "entity": {
      "undefined": {
        "scimVersion": "2.0",
        "connection": {
          "baseUrls": [
            "process.env.NEXTCLOUD_BASE_URL"
          ],
          "auth": {
            "type": "basic",
            "options": {
              "username": "process.env.NEXTCLOUD_ADMIN_USERNAME",
              "password": "process.env.NEXTCLOUD_APP_TOKEN"
            }
          },
          "options": {
            "headers": {
              "OCS-APIRequest": "true",
              "Accept": "application/xml"
            },
            "tls": {
              "rejectUnauthorized": true,
              "ca": null
            }
          },
          "proxy": {
            "host": null,
            "username": null,
            "password": null
          }
        }
      }
    },
    "map": {
      "group": {
        "id": { "mapTo": "groupid", "type": "string" },
        "displayName": { "mapTo": "groupid", "type": "string" },
        "externalId": { "mapTo": "groupid", "type": "string" },
        "members": { "mapTo": "members", "type": "complexArray" }
      },
      "user": {
        "id": { "mapTo": "userid", "type": "string" },
        "userName": { "mapTo": "userid", "type": "string" },
        "externalId": { "mapTo": "userid", "type": "string" },
        "displayName": { "mapTo": "displayname", "type": "string" },
        "active": { "mapTo": "enabled", "type": "boolean" },
        "name.givenName": { "mapTo": "givenName", "type": "string" },
        "name.familyName": { "mapTo": "familyName", "type": "string" },
        "name.formatted": { "mapTo": "displayname", "type": "string" },
        "emails": { "mapTo": "email", "type": "string", "skip": true },
        "password": { "mapTo": "password", "type": "string", "skip": true }
      }
    }
  }
}
```

Secrets: cleartext values under keys named `password`, `secret`, `clientSecret`,
`token` or `apiKey` are encrypted in the file on first start (the encryption key is
derived from the config file name plus machine id, or the `SEED` environment
variable). Prefer `process.env.NAME` references in committed config files — the
reference must be the **entire value** and a missing environment variable is a
startup error. Values can also come from shared JSON files
(`process.file.<path>`) or single-value text files (`process.text.<path>`).
See [Secrets from External Sources](https://github.com/jelhub/scimgateway#secrets-from-external-sources)
in the scimgateway README for the full details.

## Running

```bash
bun install
bun lib/plugin-nextcloud.ts   # single plugin (default port 8887)
# or: bun .                   # starts the plugins imported in index.ts
```

Quick checks:

```bash
curl http://localhost:8887/ping
curl -H "Authorization: Bearer <token>" http://localhost:8887/Users
```

## Testing

The test suite starts the plugin in-process against a mock Nextcloud OCS API
(port 9892) and calls it over SCIM/HTTP:

```bash
bun test ./test/
```

For a check against a real instance: `bun docs/agents/scim-smoke-test.ts --url http://localhost:8887 --write --groups`

## Docker

The repository ships a Bun-based image definition (`config/docker/Dockerfile`).
On every `v*` release tag, CI builds and pushes the image to GHCR with tags for
the git tag (`v0.1`), the coerced semver (`0.1.0`, `0.1`) and `latest`:

```text
ghcr.io/thomaskra/nextcloud-scimgateway-plugin
```

```bash
docker pull ghcr.io/thomaskra/nextcloud-scimgateway-plugin:latest
docker run -d -p 8887:8887 \
  -v ./config:/home/scimgateway/config:rw \
  --name nextcloud-scimgateway-plugin ghcr.io/thomaskra/nextcloud-scimgateway-plugin:latest
```

Configuration (including secrets) is mounted at runtime, never baked into the image.

### Docker Compose

The `docker/` folder contains an example `docker-compose.yml`. Secrets, the Nextcloud
base URL and the log level are passed as environment variables; the config file reads
them through `process.env.*` references, so nothing sensitive is stored on disk:

```bash
cd docker
cp .env.example .env   # fill in your values, never commit .env
docker compose up -d
```

| Variable | Used for |
| --- | --- |
| `SCIMGATEWAY_BEARER_TOKEN` | Token SCIM clients must send as `Authorization: Bearer <token>`. Basic auth is disabled in the shipped config |
| `NEXTCLOUD_BASE_URL` | Nextcloud base URL (`endpoint...connection.baseUrls[0]`) |
| `NEXTCLOUD_ADMIN_USERNAME` | Nextcloud admin user used by the endpoint connection |
| `NEXTCLOUD_APP_TOKEN` | Nextcloud app token used by the endpoint connection |
| `SCIMGATEWAY_LOGLEVEL` | Log level for file and console output: `off`, `debug`, `info`, `warn`, `error` |
| `SEED` (optional) | Encryption seed, only needed if cleartext secrets are ever written into the config file |

Notes:

- A missing environment variable is a startup error, not a silent fallback — a typo
  in `.env` stops the container instead of running with a wrong value.
- `/ping` is a health check and intentionally unauthenticated; all SCIM endpoints
  require the bearer token.
- The compose file mounts `../config` into the container. The gateway listens on
  port 8887.

## CI

- `ci.yml` — tests and typecheck on every pull request and push to `main`
- `release.yml` — on `v*` tags: tests, then Docker build and push to GHCR

## License

MIT — see [LICENSE](LICENSE).
