# Contentful Field Replacement CLI

Interactive CLI to replace a field on a Contentful content type using the CMA API. Supports two flows:

- **Normal field**: change a field's config (name, validations, localized, required, etc.).
- **Custom field / JSON object field**: swap the installed app that backs a field's editor on the content type's editor interface.

Both flows take a backup of all entries first and auto-restore field values if a mismatch is detected after the update.

## Interactive flow

1. Authenticate (CMA token, Space ID, Environment ID, CMA host).
2. **Select which type of field to replace**: Normal field or Custom field / JSON object field.
3. Normal field path:
   - Pick a content type.
   - Pick a field on that content type.
   - Provide the replacement field JSON (inline, file path, or `@<path>`).
   - The CLI validates the new config can hold current entry data (type signature, validations, required, localized).
   - On pass, backup entries + locales, then update + publish the content type.
   - On fail, the CLI exits with a clear error and does not modify anything.
4. Custom field path:
   - Pick the source custom field (an installed app).
   - The CLI scans all content types' editor interfaces to find ones using that app.
   - Pick a content type that uses the source app. The display shows which fields each content type uses it on.
   - Pick one OR multiple fields on that content type to replace. When the same app is used by several fields on the same content type, select all of them (e.g. `1,3` or `1-3` or `all`) and the CLI bundles the replacements into a **single editor-interface PUT**.
   - Pick a target installed app to replace with (excludes the source app).
   - The CLI verifies the target app's `entry-field` location supports the field type for every selected field; if any field is incompatible the run is aborted with no changes.
   - On pass, backup entries + locales (per selected field), then perform the single editor-interface update.
   - On fail, the CLI exits with a clear error and does not modify anything.
5. After the update, the CLI validates entry data retention. If any entry's field value changed, it restores from backup and republishes entries that were previously published.
6. The CLI then asks what to do next: **Exit**, **Replace another normal field**, or **Replace another custom field**. Choosing one of the latter two loops back to step 3 or 4 using the same authenticated session — handy for repetitive updates across multiple fields/content types.

## Run

```bash
npm start
```

## Backup output

```text
backup/<timestamp>/<spaceId>/<environmentId>/<contentTypeId>/
```

Files:
- `metadata.json` — snapshot info (spaceId, envId, content type id+version, field id+type, source control summary, editor interface version, counts).
- `locales.json` — all locales for the environment.
- `entries.json` — full entries for the content type (every field, every locale).
- `field-values.json` — per-entry isolated snapshot of each selected field's value, keyed by fieldId: `{ "<fieldId>": [snapshots...] }`. Works for normal and custom/JSON-object fields, single or multi-field runs.
- `content-type.json` — full content type definition (lets you restore fields/validations manually).
- `editor-interface.json` — full editor interface (lets you restore the previous app/widget binding for any field).
- `source-controls.json` — previous control entry for each selected field, keyed by fieldId. Convenience for custom-field rollback, especially when multiple fields were swapped in one go.

## Replacement field JSON format (normal field)

Inline JSON or file path (or `@path`) is accepted.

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

Rules:
- `id` must match the selected field id (if provided).
- `type` must match the selected field type (if provided).
- Data type changes are blocked.
- Pre-update validation: existing entry values must satisfy the new `validations`; toggling `required` on or `localized` off must not orphan any data.

## Pre-update validations (normal field)

Checked against entries before any write:
- `size` (string length, array length)
- `range` (number)
- `regexp` / `prohibitRegexp` (string)
- `in` (enum)
- `dateRange` (date)
- `required: true` becoming the new state — every entry's default-locale value must be non-empty.
- `localized: false` becoming the new state — no non-default locale may hold data.

## Important

- Use a CMA token with permissions for content types, entries, editor interfaces, and apps.
- Run first in a non-production environment.
- The CLI updates the content model and editor interface directly via CMA.
