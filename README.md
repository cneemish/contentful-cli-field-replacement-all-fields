# Contentful Field Replacement CLI

Interactive CLI to replace a field configuration in a Contentful content type using CMA API, with automatic backups and post-change data retention checks.

## What it does

1. Interactive auth input for:
   - CMA token (`Authorization: Bearer <token>`)
   - Space ID
   - Environment ID
   - CMA host (`api.contentful.com` by default)
2. Validates token by calling:
   - `GET /spaces/{space_id}`
   - `GET /spaces/{space_id}/environments/{environment_id}`
3. Fetches content types and lets you select one.
4. Fetches fields and lets you select one field to replace.
5. Creates backup for all entries and locales before changes.
6. Runs one of two flows:
   - Normal field flow: provide replacement field JSON, type-checked.
   - Custom field flow: lists installed apps, and if compatible, directly updates editor interface control using `fieldId` + `appDefinitionId` (keeps existing widget settings).
7. Validates field data retention on entries.
8. If data mismatch is detected, restores field data from backup and republishes entries that were previously published.

## Run

```bash
npm start
```

## Backup output

Backups are created under:

```text
backup/<timestamp>/<spaceId>/<environmentId>/<contentTypeId>/
```

Files:
- `metadata.json`
- `locales.json`
- `entries.json`
- `field-values.json`

## Replacement field JSON format (normal field)

You can pass inline JSON or file path (or `@path`).

Example:

```json
{
  "name": "Icon",
  "required": false,
  "localized": true,
  "validations": [],
  "disabled": false,
  "omitted": false
}
```

Notes:
- `id` must match selected field id (if provided).
- `type` must match selected field type (if provided).
- Data type changes are blocked.

## Important

- Use a token with required CMA permissions for content types, entries, editor interfaces, and apps.
- Run first in a non-production environment.
- The CLI updates content model and editor interface directly using CMA API.
