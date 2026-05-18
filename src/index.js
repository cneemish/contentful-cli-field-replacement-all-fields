#!/usr/bin/env node

const fs = require('node:fs/promises');
const path = require('node:path');
const process = require('node:process');

const { CmaClient, CmaRequestError, stripSys } = require('./cma');
const { Prompt } = require('./prompt');
const { clone, deepEqual, fileExists, toTimestampFolder, writeJson } = require('./utils');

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

  // The API treats this field as read-only; removing it keeps updates deterministic.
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
    // If location info is missing, we cannot confidently validate. We proceed and let CMA enforce constraints.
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

async function createBackup({ client, auth, contentType, field }) {
  logStep('Creating backup for locales and entries...');

  const backupTimestamp = toTimestampFolder(new Date());
  const backupDir = path.join(
    process.cwd(),
    'backup',
    backupTimestamp,
    auth.spaceId,
    auth.environmentId,
    contentType.sys.id
  );

  const [locales, entries] = await Promise.all([
    client.getAllLocales(),
    client.getAllEntries(contentType.sys.id),
  ]);

  const fieldSnapshots = entries.map((entry) => ({
    entryId: entry.sys.id,
    wasPublished: Boolean(entry.sys.publishedVersion),
    snapshot: getEntryFieldSnapshot(entry, field.id),
  }));

  await writeJson(path.join(backupDir, 'metadata.json'), {
    createdAt: new Date().toISOString(),
    spaceId: auth.spaceId,
    environmentId: auth.environmentId,
    contentTypeId: contentType.sys.id,
    fieldId: field.id,
    localeCount: locales.length,
    entryCount: entries.length,
  });

  await Promise.all([
    writeJson(path.join(backupDir, 'locales.json'), locales),
    writeJson(path.join(backupDir, 'entries.json'), entries),
    writeJson(path.join(backupDir, 'field-values.json'), fieldSnapshots),
  ]);

  console.log(`Backup completed: ${backupDir}`);

  return {
    backupDir,
    fieldSnapshots,
  };
}

async function replaceNormalField({ prompt, client, contentType, selectedField }) {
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

async function replaceCustomField({ prompt, client, contentType, selectedField, currentControl, space }) {
  logStep('Custom field flow selected.');
  const [installations, appDefinitions] = await Promise.all([
    client.getAppInstallations(),
    client.getAppDefinitions(space),
  ]);

  if (installations.length === 0) {
    throw new Error('No app installations found in this environment.');
  }

  const definitionById = new Map(
    appDefinitions.map((definition) => [definition.sys?.id, definition])
  );

  const installChoices = installations.map((installation) => {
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

  const selectedApp = await prompt.chooseOne('Select target custom app', installChoices, {
    toLabel: (choice) => `${choice.appName} [appDefinitionId=${choice.appDefinitionId || 'unknown'}]`,
  });

  const compatibility = appSupportsFieldType(selectedApp.definition, selectedField);
  if (!compatibility.compatible) {
    throw new Error(`${compatibility.reason} Selected field type: ${selectedField.type}.`);
  }

  console.log(`Compatibility check: ${compatibility.reason}`);
  // Proceed directly once compatible: keep existing settings (if any).
  const settings = currentControl?.settings || {};
  console.log('Proceeding with direct replacement using fieldId + appDefinitionId.');

  const editorInterface = await client.getEditorInterface(contentType.sys.id);
  const controls = Array.isArray(editorInterface.controls)
    ? [...editorInterface.controls]
    : [];

  const existingIndex = controls.findIndex((control) => control.fieldId === selectedField.id);
  const replacementControl = {
    fieldId: selectedField.id,
    widgetNamespace: 'app',
    widgetId: selectedApp.appDefinitionId,
    settings,
  };

  if (!replacementControl.widgetId) {
    throw new Error('Unable to resolve target app definition id for selected app installation.');
  }

  if (existingIndex >= 0) {
    controls[existingIndex] = replacementControl;
  } else {
    controls.push(replacementControl);
  }

  const payload = toEditorInterfacePayload({
    ...editorInterface,
    controls,
  });

  await client.updateEditorInterface(contentType.sys.id, payload, editorInterface.sys.version);
  console.log('Editor interface updated with new custom app control.');
}

async function verifyAndRestoreFieldData({ client, contentTypeId, fieldId, backupSnapshots }) {
  logStep('Validating entry data retention...');

  const currentEntries = await client.getAllEntries(contentTypeId);
  const currentById = new Map(currentEntries.map((entry) => [entry.sys.id, entry]));

  const mismatches = backupSnapshots.filter((snapshot) => {
    const entry = currentById.get(snapshot.entryId);
    if (!entry) {
      return true;
    }

    const currentSnapshot = getEntryFieldSnapshot(entry, fieldId);
    return !deepEqual(currentSnapshot, snapshot.snapshot);
  });

  if (mismatches.length === 0) {
    console.log('Data retention validated for all entries. No restore needed.');
    return {
      mismatchCount: 0,
      restoredCount: 0,
      republishedCount: 0,
    };
  }

  console.warn(`Detected ${mismatches.length} entries with field-value mismatch. Restoring from backup...`);

  let restoredCount = 0;
  let republishedCount = 0;

  for (const item of mismatches) {
    const latestEntry = await client.getEntry(item.entryId);
    const nextEntry = clone(latestEntry);

    if (!nextEntry.fields) {
      nextEntry.fields = {};
    }

    if (item.snapshot.exists) {
      nextEntry.fields[fieldId] = clone(item.snapshot.value);
    } else {
      delete nextEntry.fields[fieldId];
    }

    const updatedEntry = await client.updateEntry(
      item.entryId,
      stripSys(nextEntry),
      latestEntry.sys.version
    );

    restoredCount += 1;

    if (item.wasPublished) {
      try {
        await client.publishEntry(item.entryId, updatedEntry.sys.version);
        republishedCount += 1;
      } catch (error) {
        console.warn(
          `Failed to republish entry ${item.entryId} after restore: ${summarizeError(error)}`
        );
      }
    }
  }

  console.log(`Restore complete. Restored ${restoredCount} entries.`);

  return {
    mismatchCount: mismatches.length,
    restoredCount,
    republishedCount,
  };
}

async function run() {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log('Usage: npm start');
    console.log('');
    console.log('Interactive flow:');
    console.log('1. Enter CMA auth (token, space, environment, host).');
    console.log('2. Select content type and field.');
    console.log('3. Backup all locales + entries.');
    console.log('4. Replace normal/custom field config.');
    console.log('5. Validate retention and auto-restore mismatched entries.');
    return;
  }

  const prompt = new Prompt();

  try {
    console.log('Contentful Field Replacement CLI');

    const { auth, client, space } = await authenticate(prompt);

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
    const currentControl = getFieldControl(editorInterface, selectedField.id);

    console.log(`\nSelected content type: ${toDisplayName(contentType)}`);
    console.log(`Selected field: ${formatFieldLabel(selectedField)}`);

    const proceed = await prompt.confirm('Continue with replacement flow?', {
      defaultYes: true,
    });

    if (!proceed) {
      console.log('Stopped by user before changes.');
      return;
    }

    const backup = await createBackup({
      client,
      auth,
      contentType,
      field: selectedField,
    });

    if (isCustomFieldControl(currentControl)) {
      await replaceCustomField({
        prompt,
        client,
        contentType,
        selectedField,
        currentControl,
        space,
      });
    } else {
      await replaceNormalField({
        prompt,
        client,
        contentType,
        selectedField,
      });
    }

    const retentionResult = await verifyAndRestoreFieldData({
      client,
      contentTypeId: contentType.sys.id,
      fieldId: selectedField.id,
      backupSnapshots: backup.fieldSnapshots,
    });

    console.log('\nFlow completed successfully.');
    console.log(`Backup path: ${backup.backupDir}`);
    console.log(`Entries checked: ${backup.fieldSnapshots.length}`);
    console.log(`Mismatches detected: ${retentionResult.mismatchCount}`);
    console.log(`Entries restored: ${retentionResult.restoredCount}`);
    console.log(`Entries republished: ${retentionResult.republishedCount}`);
  } catch (error) {
    console.error(`\nFailed: ${summarizeError(error)}`);
    process.exitCode = 1;
  } finally {
    prompt.close();
  }
}

run();
