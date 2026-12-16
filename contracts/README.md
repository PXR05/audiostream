# AudioStream API Contract

`audiostream` owns the versioned OpenAPI 3.0.3 contract at [`contracts/v1/openapi.json`](./v1/openapi.json).

## Versioning Policy

- **URL Prefix**: All contract routes live under `/v1/...`. Legacy unversioned aliases return `Deprecation: true` and `Link: </v1/...>; rel="successor-version"`.
- **Response Headers**: Every response includes `X-API-Version` (`v1`) and `X-AudioStream-Contract-Version` (`1.0.0`).
- **Additive Changes**: Adding optional fields or new endpoints stays within `v1`. Breaking changes require a new major version (`v2`).
- **Runtime Capabilities**: `GET /v1/capabilities` reports admin-toggleable server features.

## Exporting & Checking Drift

```bash
bun run contract:export   # Regenerate contracts/v1/openapi.json
bun run contract:check    # Fail if contracts/v1/openapi.json is out of date
bun run test:contract     # Run contract & capability enforcement tests
```

Breaking-change diff against a base spec:

```bash
oasdiff breaking <base-openapi.json> contracts/v1/openapi.json
```
