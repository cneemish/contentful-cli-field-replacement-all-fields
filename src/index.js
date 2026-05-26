#!/usr/bin/env node

const fs = require('node:fs/promises');
const path = require('node:path');
const process = require('node:process');

const { CmaClient, CmaRequestError, stripSys } = require('./cma');
const { Prompt } = require('./prompt');
const { clone, deepEqual, fileExists, toTimestampFolder, writeJson } = require('./utils');
const { validateEntriesAgainstField, formatFailures } = require('./validation');

const AUTH_CACHE_FILE = path.join(process.cwd(), '.contentful-auth.json');

function logStep(message) {
  console.log(`\n${message}`);
}

function formatFieldLabel(field) {
  return `${field.name || field.id} [id=${field.id}, type=${field.type}]`;
}

function fieldTypeSignature(field) {
  return {
    type: field.type || null,
    linkType: field.linkType || null,
    itemsType: field.items?.type || null,
    itemsLinkType: field.items?.linkType || null,
  };
}

function isSameFieldType(left, right) {
  return deepEqual(fieldTypeSignature(left), fieldTypeSignature(right));
}

function isCustomFieldControl(control) {
  if (!control) {
    return false;
  }

  return control.widgetNamespace === 'app' || control.widgetNamespace === 'extension';
}

function getFieldControl(editorInterface, fieldId) {
  return (editorInterface.controls || []).find((control) => control.fieldId === fieldId);
}

function toDisplayName(contentType) {
  const name = contentType.name || contentType.sys?.id;
  const id = contentType.sys?.id || 'unknown';
  return `${name} (${id})`;
}

function getEntryFieldSnapshot(entry, fieldId) {
  const fields = entry.fields || {};
  const hasField = Object.prototype.hasOwnProperty.call(fields, fieldId);

  return {
    exists: hasField,
    value: hasField ? clone(fields[fieldId]) : null,
  };
}

function parseJsonOrThrow(raw, label) {
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`Invalid JSON provided for ${label}.`);
  }
}

async function readJsonInput(input, label) {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new Error(`Missing JSON input for ${label}.`);
  }

  const fileFromAt = trimmed.startsWith('@') ? trimmed.slice(1).trim() : null;
  if (fileFromAt) {
    const data = await fs.readFile(path.resolve(fileFromAt), 'utf8');
    return parseJsonOrThrow(data, label);
  }

  const resolvedPath = path.resolve(trimmed);
  if (trimmed.endsWith('.json') && (await fileExists(resolvedPath))) {
    const data = await fs.readFile(resolvedPath, 'utf8');
    return parseJsonOrThrow(data, label);
  }

  return parseJsonOrThrow(trimmed, label);
}

function summarizeError(error) {
  if (error instanceof CmaRequestError) {
    const parts = [error.message];

    if (error.status) {
      parts.push(`HTTP ${error.status}`);
    }

    if (error.requestId) {
      parts.push(`requestId=${error.requestId}`);
    }

    return parts.join(' | ');
  }

  return error.message || String(error);
}

function toContentTypeUpdatePayload(contentType) {
  const payload = {
    name: contentType.name,
    description: contentType.description,
    displayField: contentType.displayField,
    fields: contentType.fields,
  };

  if (contentType.metadata) {
    payload.metadata = contentType.metadata;
  }

  if (contentType.omitted !== undefined) {
    payload.omitted = contentType.omitted;
  }

  return payload;
}

function toEditorInterfacePayload(editorInterface) {
  const payload = stripSys(editorInterface);
  delete payload.defaultSidebarWidgets;
  return payload;
}

function extractAppDefinitionIdFromInstallation(installation) {
  return (
    installation?.sys?.appDefinition?.sys?.id ||
    installation?.appDefinition?.sys?.id ||
    null
  );
}

function matchesFieldTypeConstraint(field, constraint) {
  if (!constraint || typeof constraint !== 'object') {
    return true;
  }

  if (constraint.type && constraint.type !== field.type) {
    return false;
  }

  if (field.type === 'Link' && constraint.linkType && constraint.linkType !== field.linkType) {
    return false;
  }

  if (field.type === 'Array' && constraint.items) {
    const items = field.items || {};
    if (constraint.items.type && constraint.items.type !== items.type) {
      return false;
    }

    if (constraint.items.linkType && constraint.items.linkType !== items.linkType) {
      return false;
    }
  }

  return true;
}

function appSupportsFieldType(appDefinition, field) {
  const locations = Array.isArray(appDefinition?.locations) ? appDefinition.locations : [];
  const entryFieldLocations = locations.filter((location) => location?.location === 'entry-field');

  if (entryFieldLocations.length === 0) {
    return { compatible: true, reason: 'No explicit field type constraints in app definition.' };
  }

  const allConstraints = entryFieldLocations
    .flatMap((location) => (Array.isArray(location.fieldTypes) ? location.fieldTypes : []));

  if (allConstraints.length === 0) {
    return { compatible: true, reason: 'App has entry-field location without explicit field type constraints.' };
  }

  const compatible = allConstraints.some((constraint) => matchesFieldTypeConstraint(field, constraint));
  return {
    compatible,
    reason: compatible
      ? 'Field type is compatible with app entry-field constraints.'
      : 'Selected app does not support the selected field data type.',
  };
}

async function loadSavedAuth() {
  if (!(await fileExists(AUTH_CACHE_FILE))) {
    return null;
  }

  try {
    const data = await fs.readFile(AUTH_CACHE_FILE, 'utf8');
    return JSON.parse(data);
  } catch {
    return null;
  }
}

async function promptForAuth(prompt, savedAuth) {
  if (savedAuth) {
    const useSaved = await prompt.confirm(
      `Use saved auth for space=${savedAuth.spaceId}, environment=${savedAuth.environmentId}, host=${savedAuth.host || 'api.contentful.com'}?`,
      { defaultYes: true }
    );

    if (useSaved) {
      return savedAuth;
    }
  }

  console.log('\nToken input is visible in terminal. Use a PAT with CMA permissions (with or without "Bearer").');

  const token = await prompt.ask('Authorization token');
  const spaceId = await prompt.ask('Space ID');
  const environmentId = await prompt.ask('Environment ID', { defaultValue: 'master' });
  const host = await prompt.ask('CMA host', { defaultValue: 'api.contentful.com' });

  return { token, spaceId, environmentId, host };
}

async function authenticate(prompt) {
  const savedAuth = await loadSavedAuth();

  while (true) {
    const auth = await promptForAuth(prompt, savedAuth);
    const client = new CmaClient(auth);

    try {
      const [space, environment] = await Promise.all([client.getSpace(), client.getEnvironment()]);

      if (!space?.sys?.id || !environment?.sys?.id) {
        throw new Error(
          'Authentication response shape was invalid. Check token and host (expected host: api.contentful.com).'
        );
      }

      console.log(`\nAuthenticated: space=${space.sys?.id}, environment=${environment.sys?.id}`);

      const saveAuth = await prompt.confirm('Save these auth settings for next run?', {
        defaultYes: false,
      });

      if (saveAuth) {
        await writeJson(AUTH_CACHE_FILE, auth);
      }

      return { auth, client, space, environment };
    } catch (error) {
      console.error(`\nAuthentication failed: ${summarizeError(error)}`);
      const retry = await prompt.confirm('Try authentication again?', { defaultYes: true });
      if (!retry) {
        throw error;
      }
    }
  }
}

async function chooseTopLevelFlow(prompt) {
  const options = [
    { value: 'normal', label: 'Normal field' },
    { value: 'custom', label: 'Custom Field / JSON object field' },
  ];

  const choice = await prompt.chooseOne('Select which type of field to replace', options, {
    toLabel: (option) => option.label,
  });

  return choice.value;
}

async function chooseNextAction(prompt) {
  const options = [
    { value: 'exit', label: 'Exit' },
    { value: 'normal', label: 'Replace another normal field' },
    { value: 'custom', label: 'Replace another custom field / JSON object field' },
  ];

  const choice = await prompt.chooseOne('What would you like to do next?', options, {
    toLabel: (option) => option.label,
  });

  return choice.value;
}

async function selectContentType(prompt, client) {
  logStep('Fetching content types...');
  const contentTypes = await client.getAllContentTypes();

  if (contentTypes.length === 0) {
    throw new Error('No content types found in this environment.');
  }

  contentTypes.sort((a, b) => toDisplayName(a).localeCompare(toDisplayName(b)));

  return prompt.chooseOne('Select content type to update', contentTypes, {
    toLabel: (contentType) => toDisplayName(contentType),
  });
}

async function selectField(prompt, contentType, editorInterface) {
  if (!Array.isArray(contentType.fields) || contentType.fields.length === 0) {
    throw new Error(`Content type ${contentType.sys?.id} has no fields.`);
  }

  const fields = contentType.fields.map((field) => {
    const control = getFieldControl(editorInterface, field.id);
    const customTag = isCustomFieldControl(control) ? 'custom-app' : 'normal';
    return {
      ...field,
      __control: control,
      __kind: customTag,
    };
  });

  return prompt.chooseOne('Select field to replace', fields, {
    toLabel: (field) => `${formatFieldLabel(field)} [${field.__kind}]`,
  });
}

async function createBackup({ client, auth, contentType, field, fields, editorInterface }) {
  const fieldList = Array.isArray(fields) && fields.length > 0 ? fields : [field];
  if (!fieldList[0]) {
    throw new Error('createBackup requires at least one field.');
  }

  logStep(`Creating backup for ${fieldList.length} field(s), locales, entries, content type and editor interface...`);

  const backupTimestamp = toTimestampFolder(new Date());
  const backupDir = path.join(
    process.cwd(),
    'backup',
    backupTimestamp,
    auth.spaceId,
    auth.environmentId,
    contentType.sys.id
  );

  const editorInterfacePromise = editorInterface
    ? Promise.resolve(editorInterface)
    : client.getEditorInterface(contentType.sys.id).catch((error) => {
        if (error instanceof CmaRequestError && error.status === 404) {
          return null;
        }
        throw error;
      });

  const [locales, entries, editorInterfaceSnapshot] = await Promise.all([
    client.getAllLocales(),
    client.getAllEntries(contentType.sys.id),
    editorInterfacePromise,
  ]);

  const snapshotsByFieldId = {};
  const sourceControlsByFieldId = {};

  for (const f of fieldList) {
    snapshotsByFieldId[f.id] = entries.map((entry) => ({
      entryId: entry.sys.id,
      wasPublished: Boolean(entry.sys.publishedVersion),
      snapshot: getEntryFieldSnapshot(entry, f.id),
    }));

    sourceControlsByFieldId[f.id] = editorInterfaceSnapshot
      ? getFieldControl(editorInterfaceSnapshot, f.id) || null
      : null;
  }

  await writeJson(path.join(backupDir, 'metadata.json'), {
    createdAt: new Date().toISOString(),
    spaceId: auth.spaceId,
    environmentId: auth.environmentId,
    contentTypeId: contentType.sys.id,
    contentTypeVersion: contentType.sys.version,
    fields: fieldList.map((f) => ({
      fieldId: f.id,
      fieldType: f.type,
      sourceControl: sourceControlsByFieldId[f.id]
        ? {
            widgetNamespace: sourceControlsByFieldId[f.id].widgetNamespace || null,
            widgetId: sourceControlsByFieldId[f.id].widgetId || null,
          }
        : null,
    })),
    editorInterfaceVersion: editorInterfaceSnapshot?.sys?.version || null,
    localeCount: locales.length,
    entryCount: entries.length,
  });

  const writes = [
    writeJson(path.join(backupDir, 'locales.json'), locales),
    writeJson(path.join(backupDir, 'entries.json'), entries),
    writeJson(path.join(backupDir, 'field-values.json'), snapshotsByFieldId),
    writeJson(path.join(backupDir, 'content-type.json'), contentType),
  ];

  if (editorInterfaceSnapshot) {
    writes.push(writeJson(path.join(backupDir, 'editor-interface.json'), editorInterfaceSnapshot));
  }

  if (Object.values(sourceControlsByFieldId).some((c) => c !== null)) {
    writes.push(writeJson(path.join(backupDir, 'source-controls.json'), sourceControlsByFieldId));
  }

  await Promise.all(writes);

  console.log(`Backup completed: ${backupDir}`);

  const totalSnapshotCount = Object.values(snapshotsByFieldId).reduce(
    (sum, arr) => sum + arr.length,
    0
  );

  return {
    backupDir,
    snapshotsByFieldId,
    sourceControlsByFieldId,
    locales,
    entries,
    editorInterface: editorInterfaceSnapshot,
    totalSnapshotCount,
  };
}

async function replaceNormalField({ prompt, client, contentType, selectedField, locales, entries }) {
  logStep('Normal field flow selected.');
  console.log('Provide replacement field JSON inline, or file path, or @<path>.');

  const rawInput = await prompt.ask('Replacement field JSON / path');
  const replacementFieldInput = await readJsonInput(rawInput, 'replacement field');

  if (typeof replacementFieldInput !== 'object' || replacementFieldInput === null || Array.isArray(replacementFieldInput)) {
    throw new Error('Replacement field JSON must be an object.');
  }

  if (replacementFieldInput.id && replacementFieldInput.id !== selectedField.id) {
    throw new Error(
      `Replacement field id must match selected field id (${selectedField.id}).`
    );
  }

  if (replacementFieldInput.type && replacementFieldInput.type !== selectedField.type) {
    throw new Error(
      `Field type mismatch. Selected=${selectedField.type}, replacement=${replacementFieldInput.type}.`
    );
  }

  const currentField = contentType.fields.find((field) => field.id === selectedField.id);
  if (!currentField) {
    throw new Error(`Selected field ${selectedField.id} does not exist on content type.`);
  }

  const mergedField = {
    ...currentField,
    ...replacementFieldInput,
    id: currentField.id,
    type: currentField.type,
  };

  if (!isSameFieldType(currentField, mergedField)) {
    throw new Error('Cannot change field data type. This would risk data loss.');
  }

  logStep('Validating if the new field config can hold current entry data...');
  const validation = validateEntriesAgainstField({
    entries,
    fieldId: selectedField.id,
    currentField,
    newField: mergedField,
    locales,
  });

  if (!validation.ok) {
    console.error('\nValidation failed. The new field config cannot hold current data:');
    console.error(formatFailures(validation.failures));
    throw new Error('Field cannot be replaced: existing entry values would violate new constraints.');
  }

  console.log('Pre-update validation passed. Entry values are compatible with the new field config.');

  const updatedContentType = clone(contentType);
  updatedContentType.fields = updatedContentType.fields.map((field) =>
    field.id === selectedField.id ? mergedField : field
  );

  const payload = toContentTypeUpdatePayload(updatedContentType);

  const updated = await client.updateContentType(
    contentType.sys.id,
    payload,
    contentType.sys.version
  );

  try {
    await client.publishContentType(contentType.sys.id, updated.sys.version);
    console.log('Content type updated and published.');
  } catch (error) {
    console.warn(
      `Content type was updated but publish failed: ${summarizeError(error)}`
    );
  }
}

async function replaceCustomField({
  client,
  contentType,
  selectedFields,
  sourceControlsByFieldId,
  targetApp,
}) {
  if (!Array.isArray(selectedFields) || selectedFields.length === 0) {
    throw new Error('replaceCustomField requires at least one selected field.');
  }

  if (!targetApp?.appDefinitionId) {
    throw new Error('Unable to resolve target app definition id for selected app installation.');
  }

  logStep(`Replacing custom field control on ${selectedFields.length} field(s) in a single editor-interface update...`);

  for (const field of selectedFields) {
    const compatibility = appSupportsFieldType(targetApp.definition, field);
    if (!compatibility.compatible) {
      throw new Error(
        `${compatibility.reason} Field ${field.id} (type ${field.type}) cannot be replaced.`
      );
    }
    console.log(`  - ${field.id}: ${compatibility.reason}`);
  }

  const editorInterface = await client.getEditorInterface(contentType.sys.id);
  const controls = Array.isArray(editorInterface.controls)
    ? [...editorInterface.controls]
    : [];

  for (const field of selectedFields) {
    const settings = sourceControlsByFieldId?.[field.id]?.settings || {};
    const replacementControl = {
      fieldId: field.id,
      widgetNamespace: 'app',
      widgetId: targetApp.appDefinitionId,
      settings,
    };

    const existingIndex = controls.findIndex((control) => control.fieldId === field.id);
    if (existingIndex >= 0) {
      controls[existingIndex] = replacementControl;
    } else {
      controls.push(replacementControl);
    }
  }

  const payload = toEditorInterfacePayload({
    ...editorInterface,
    controls,
  });

  await client.updateEditorInterface(contentType.sys.id, payload, editorInterface.sys.version);
  console.log(`Editor interface updated. ${selectedFields.length} field(s) now bound to ${targetApp.appName}.`);
}

async function verifyAndRestoreFieldData({ client, contentTypeId, snapshotsByFieldId }) {
  logStep('Validating entry data retention for replaced field(s)...');

  const fieldIds = Object.keys(snapshotsByFieldId);
  const currentEntries = await client.getAllEntries(contentTypeId);
  const currentById = new Map(currentEntries.map((entry) => [entry.sys.id, entry]));

  const restorePlans = new Map(); // entryId -> { wasPublished, fields: { fieldId -> snapshot } }
  let mismatchCount = 0;

  for (const fieldId of fieldIds) {
    const snapshots = snapshotsByFieldId[fieldId];
    const mismatches = snapshots.filter((snapshot) => {
      const entry = currentById.get(snapshot.entryId);
      if (!entry) {
        return true;
      }
      const currentSnapshot = getEntryFieldSnapshot(entry, fieldId);
      return !deepEqual(currentSnapshot, snapshot.snapshot);
    });

    if (mismatches.length === 0) {
      console.log(`  - ${fieldId}: data retention OK`);
      continue;
    }

    console.warn(`  - ${fieldId}: ${mismatches.length} entries with mismatch (queued for restore)`);
    mismatchCount += mismatches.length;

    for (const item of mismatches) {
      const existing = restorePlans.get(item.entryId);
      if (existing) {
        existing.fields[fieldId] = item.snapshot;
      } else {
        restorePlans.set(item.entryId, {
          wasPublished: item.wasPublished,
          fields: { [fieldId]: item.snapshot },
        });
      }
    }
  }

  if (restorePlans.size === 0) {
    console.log('Data retention validated for all fields. No restore needed.');
    return { mismatchCount: 0, restoredCount: 0, republishedCount: 0 };
  }

  console.warn(`Restoring ${restorePlans.size} entries (one PUT per entry, covering all affected fields)...`);

  let restoredCount = 0;
  let republishedCount = 0;

  for (const [entryId, plan] of restorePlans) {
    const latestEntry = await client.getEntry(entryId);
    const nextEntry = clone(latestEntry);

    if (!nextEntry.fields) {
      nextEntry.fields = {};
    }

    for (const [fieldId, snapshot] of Object.entries(plan.fields)) {
      if (snapshot.exists) {
        nextEntry.fields[fieldId] = clone(snapshot.value);
      } else {
        delete nextEntry.fields[fieldId];
      }
    }

    const updatedEntry = await client.updateEntry(
      entryId,
      stripSys(nextEntry),
      latestEntry.sys.version
    );

    restoredCount += 1;

    if (plan.wasPublished) {
      try {
        await client.publishEntry(entryId, updatedEntry.sys.version);
        republishedCount += 1;
      } catch (error) {
        console.warn(
          `Failed to republish entry ${entryId} after restore: ${summarizeError(error)}`
        );
      }
    }
  }

  console.log(`Restore complete. Restored ${restoredCount} entries.`);

  return {
    mismatchCount,
    restoredCount,
    republishedCount,
  };
}

async function buildAppChoices(client, space) {
  const [installations, appDefinitions] = await Promise.all([
    client.getAppInstallations(),
    client.getAppDefinitions(space),
  ]);

  const definitionById = new Map(
    appDefinitions.map((definition) => [definition.sys?.id, definition])
  );

  return installations.map((installation) => {
    const appDefinitionId = extractAppDefinitionIdFromInstallation(installation);
    const definition = definitionById.get(appDefinitionId);

    return {
      installation,
      appDefinitionId,
      appName:
        definition?.name ||
        installation?.sys?.id ||
        appDefinitionId ||
        'Unknown app',
      definition,
    };
  });
}

async function findContentTypesUsingApp(client, contentTypes, appDefinitionId) {
  const matches = [];

  for (const contentType of contentTypes) {
    let editorInterface;
    try {
      editorInterface = await client.getEditorInterface(contentType.sys.id);
    } catch (error) {
      if (error instanceof CmaRequestError && error.status === 404) {
        continue;
      }
      throw error;
    }

    const usedFields = (editorInterface.controls || [])
      .filter(
        (control) =>
          control.widgetNamespace === 'app' && control.widgetId === appDefinitionId
      )
      .map((control) => control.fieldId);

    if (usedFields.length > 0) {
      matches.push({ contentType, editorInterface, usedFieldIds: usedFields });
    }
  }

  return matches;
}

async function runNormalFlow({ prompt, auth, client }) {
  const selectedContentTypeSummary = await selectContentType(prompt, client);
  const contentType = await client.getContentType(selectedContentTypeSummary.sys.id);

  let editorInterface;
  try {
    editorInterface = await client.getEditorInterface(contentType.sys.id);
  } catch (error) {
    throw new Error(
      `Could not fetch editor interface for content type ${contentType.sys.id}. Ensure the content type is activated. ${summarizeError(error)}`
    );
  }

  const selectedField = await selectField(prompt, contentType, editorInterface);

  console.log(`\nSelected content type: ${toDisplayName(contentType)}`);
  console.log(`Selected field: ${formatFieldLabel(selectedField)}`);

  const proceed = await prompt.confirm('Continue with replacement flow?', { defaultYes: true });
  if (!proceed) {
    console.log('Stopped by user before changes.');
    return null;
  }

  const backup = await createBackup({
    client,
    auth,
    contentType,
    fields: [selectedField],
    editorInterface,
  });

  await replaceNormalField({
    prompt,
    client,
    contentType,
    selectedField,
    locales: backup.locales,
    entries: backup.entries,
  });

  const retentionResult = await verifyAndRestoreFieldData({
    client,
    contentTypeId: contentType.sys.id,
    snapshotsByFieldId: backup.snapshotsByFieldId,
  });

  return { backup, retentionResult, contentType, selectedFields: [selectedField] };
}

async function runCustomFlow({ prompt, auth, client, space }) {
  logStep('Fetching app installations...');
  const appChoices = await buildAppChoices(client, space);

  if (appChoices.length === 0) {
    throw new Error('No app installations found in this environment. Install an app first.');
  }

  const sourceApp = await prompt.chooseOne('Select the source custom field (app)', appChoices, {
    toLabel: (choice) =>
      `${choice.appName} [appDefinitionId=${choice.appDefinitionId || 'unknown'}]`,
  });

  if (!sourceApp.appDefinitionId) {
    throw new Error('Selected app installation has no resolvable app definition id.');
  }

  logStep(`Searching for content types using "${sourceApp.appName}"...`);
  const contentTypes = await client.getAllContentTypes();
  const usingMatches = await findContentTypesUsingApp(client, contentTypes, sourceApp.appDefinitionId);

  if (usingMatches.length === 0) {
    throw new Error(
      `No content types use app "${sourceApp.appName}" on any field. Nothing to replace.`
    );
  }

  const selectedMatch = await prompt.chooseOne(
    'Select content type that uses this custom field',
    usingMatches,
    {
      toLabel: (match) =>
        `${toDisplayName(match.contentType)} (uses on: ${match.usedFieldIds.join(', ')})`,
    }
  );

  const fullContentType = await client.getContentType(selectedMatch.contentType.sys.id);
  const usedFieldChoices = fullContentType.fields.filter((field) =>
    selectedMatch.usedFieldIds.includes(field.id)
  );

  if (usedFieldChoices.length === 0) {
    throw new Error('Selected content type does not have any fields using the source app.');
  }

  let selectedFields;
  if (usedFieldChoices.length === 1) {
    selectedFields = [usedFieldChoices[0]];
    console.log(`\nOnly one field on this content type uses ${sourceApp.appName}: ${formatFieldLabel(selectedFields[0])}`);
  } else {
    selectedFields = await prompt.chooseMany(
      `Select one or more fields on ${toDisplayName(fullContentType)} to replace`,
      usedFieldChoices,
      { toLabel: (field) => formatFieldLabel(field) }
    );
  }

  const targetCandidates = appChoices.filter(
    (choice) =>
      choice.appDefinitionId && choice.appDefinitionId !== sourceApp.appDefinitionId
  );

  if (targetCandidates.length === 0) {
    throw new Error(
      'No other installed apps available to replace this custom field. Install another app first.'
    );
  }

  const targetApp = await prompt.chooseOne(
    'Select the target custom field (app) to replace with',
    targetCandidates,
    {
      toLabel: (choice) =>
        `${choice.appName} [appDefinitionId=${choice.appDefinitionId}]`,
    }
  );

  logStep('Validating that target app can replace the source on selected field(s)...');
  const incompatibleFields = [];
  for (const field of selectedFields) {
    const compatibility = appSupportsFieldType(targetApp.definition, field);
    if (!compatibility.compatible) {
      incompatibleFields.push({ field, reason: compatibility.reason });
    } else {
      console.log(`  - ${field.id} (${field.type}): ${compatibility.reason}`);
    }
  }
  if (incompatibleFields.length > 0) {
    for (const { field, reason } of incompatibleFields) {
      console.error(`  - ${field.id} (${field.type}): ${reason}`);
    }
    throw new Error('One or more fields cannot be replaced: target app does not support their type.');
  }

  console.log(`\nSelected content type: ${toDisplayName(fullContentType)}`);
  console.log(`Selected field(s): ${selectedFields.map((f) => f.id).join(', ')}`);
  console.log(`Replacing app: ${sourceApp.appName} -> ${targetApp.appName}`);

  const proceed = await prompt.confirm('Continue with replacement flow?', { defaultYes: true });
  if (!proceed) {
    console.log('Stopped by user before changes.');
    return null;
  }

  const backup = await createBackup({
    client,
    auth,
    contentType: fullContentType,
    fields: selectedFields,
    editorInterface: selectedMatch.editorInterface,
  });

  await replaceCustomField({
    client,
    contentType: fullContentType,
    selectedFields,
    sourceControlsByFieldId: backup.sourceControlsByFieldId,
    targetApp,
  });

  const retentionResult = await verifyAndRestoreFieldData({
    client,
    contentTypeId: fullContentType.sys.id,
    snapshotsByFieldId: backup.snapshotsByFieldId,
  });

  return { backup, retentionResult, contentType: fullContentType, selectedFields };
}

async function run() {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log('Usage: npm start');
    console.log('');
    console.log('Interactive flow:');
    console.log('1. Enter CMA auth (token, space, environment, host).');
    console.log('2. Choose flow: Normal field OR Custom Field / JSON object field.');
    console.log('3. Normal: pick CT, pick field, provide replacement JSON, pre-validate against entries.');
    console.log('4. Custom: pick source app, pick a CT that uses it, pick one OR multiple fields, pick target app.');
    console.log('   Multi-field selection bundles all replacements into a single editor-interface update.');
    console.log('5. Backup all locales + entries.');
    console.log('6. Apply replacement.');
    console.log('7. Validate retention and auto-restore mismatched entries.');
    console.log('8. Choose next action: Exit, replace another normal field, or replace another custom field.');
    return;
  }

  const prompt = new Prompt();

  try {
    console.log('Contentful Field Replacement CLI');

    const { auth, client, space } = await authenticate(prompt);
    let flow = await chooseTopLevelFlow(prompt);

    while (true) {
      const result = flow === 'normal'
        ? await runNormalFlow({ prompt, auth, client })
        : await runCustomFlow({ prompt, auth, client, space });

      if (result) {
        console.log('\nFlow completed successfully.');
        console.log(`Backup path: ${result.backup.backupDir}`);
        console.log(`Fields replaced: ${result.selectedFields.map((f) => f.id).join(', ')}`);
        console.log(`Entry snapshots taken: ${result.backup.totalSnapshotCount}`);
        console.log(`Mismatches detected: ${result.retentionResult.mismatchCount}`);
        console.log(`Entries restored: ${result.retentionResult.restoredCount}`);
        console.log(`Entries republished: ${result.retentionResult.republishedCount}`);
      }

      const next = await chooseNextAction(prompt);
      if (next === 'exit') {
        console.log('\nExiting. Goodbye.');
        break;
      }

      flow = next;
    }
  } catch (error) {
    console.error(`\nFailed: ${summarizeError(error)}`);
    process.exitCode = 1;
  } finally {
    prompt.close();
  }
}

run();
