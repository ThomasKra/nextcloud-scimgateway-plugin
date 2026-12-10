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

- `scimgateway` — gateway core: port, gateway authentication (`auth.basic` etc.),
  logging. The IdP (Entra ID, Okta, Authentik, ...) authenticates against this.
- `entity.<name>.connection` — the Nextcloud endpoint. The plugin uses basic auth
  with `username:app-token` against the first configured base URL:

```json
{
  "entity": {
    "undefined": {
      "connection": {
        "baseUrls": ["https://cloud.example.com"],
        "auth": {
          "type": "basic",
          "options": {
            "username": "admin",
            "password": "<app-token>"
          }
        }
      }
    }
  }
}
```

Secrets in cleartext are encrypted by the gateway on first start; prefer
`process.env.NAME` references in the config file.

## Running

```bash
bun install
bun lib/plugin-nextcloud.ts   # single plugin (default port 8887)
# or: bun .                   # starts the plugins imported in index.ts
```

Quick checks:

```bash
curl -u gwadmin:password http://localhost:8887/ping
curl -u gwadmin:password http://localhost:8887/Users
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

## CI

- `ci.yml` — tests and typecheck on every pull request and push to `main`
- `release.yml` — on `v*` tags: tests, then Docker build and push to GHCR

## License

MIT — see [LICENSE](LICENSE).
