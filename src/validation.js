// Validates existing entry values against a candidate new field definition.
// Returns { ok, failures: [{ entryId, locale, kind, detail }] }.

function isNil(value) {
  return value === undefined || value === null;
}

function isEmpty(value) {
  if (isNil(value)) {
    return true;
  }

  if (typeof value === 'string') {
    return value.length === 0;
  }

  if (Array.isArray(value)) {
    return value.length === 0;
  }

  if (typeof value === 'object') {
    return Object.keys(value).length === 0;
  }

  return false;
}

function valueSize(value, fieldType) {
  if (typeof value === 'string') {
    return value.length;
  }

  if (Array.isArray(value)) {
    return value.length;
  }

  if (fieldType === 'Object' && value && typeof value === 'object') {
    return Object.keys(value).length;
  }

  return null;
}

function isWithinRange(numericValue, { min, max }) {
  if (typeof min === 'number' && numericValue < min) {
    return false;
  }

  if (typeof max === 'number' && numericValue > max) {
    return false;
  }

  return true;
}

function compileRegex({ pattern, flags }) {
  if (!pattern) {
    return null;
  }

  try {
    return new RegExp(pattern, flags || '');
  } catch {
    return null;
  }
}

function checkValidations(validations, value, fieldType) {
  const failures = [];

  if (!Array.isArray(validations) || validations.length === 0) {
    return failures;
  }

  for (const validation of validations) {
    if (!validation || typeof validation !== 'object') {
      continue;
    }

    if (validation.size) {
      const size = valueSize(value, fieldType);
      if (size !== null && !isWithinRange(size, validation.size)) {
        failures.push({ kind: 'size', detail: { actual: size, ...validation.size } });
      }
    }

    if (validation.range && typeof value === 'number') {
      if (!isWithinRange(value, validation.range)) {
        failures.push({ kind: 'range', detail: { actual: value, ...validation.range } });
      }
    }

    if (validation.regexp && typeof value === 'string') {
      const regex = compileRegex(validation.regexp);
      if (regex && !regex.test(value)) {
        failures.push({ kind: 'regexp', detail: { pattern: validation.regexp.pattern } });
      }
    }

    if (validation.prohibitRegexp && typeof value === 'string') {
      const regex = compileRegex(validation.prohibitRegexp);
      if (regex && regex.test(value)) {
        failures.push({ kind: 'prohibitRegexp', detail: { pattern: validation.prohibitRegexp.pattern } });
      }
    }

    if (Array.isArray(validation.in)) {
      if (!validation.in.includes(value)) {
        failures.push({ kind: 'in', detail: { actual: value, allowed: validation.in } });
      }
    }

    if (validation.dateRange && typeof value === 'string') {
      const timestamp = Date.parse(value);
      if (!Number.isNaN(timestamp)) {
        const minTs = validation.dateRange.min ? Date.parse(validation.dateRange.min) : null;
        const maxTs = validation.dateRange.max ? Date.parse(validation.dateRange.max) : null;
        if ((minTs !== null && timestamp < minTs) || (maxTs !== null && timestamp > maxTs)) {
          failures.push({ kind: 'dateRange', detail: { actual: value, ...validation.dateRange } });
        }
      }
    }

    if (Array.isArray(validation.linkContentType) && value?.sys?.linkType === 'Entry') {
      // We can't verify the linked entry's content type without an extra fetch.
      // Caller can supply a resolver if needed; otherwise we skip this check.
    }
  }

  return failures;
}

function checkValueForField(field, value) {
  const failures = checkValidations(field.validations, value, field.type);

  if (field.type === 'Array' && Array.isArray(value) && field.items) {
    value.forEach((item, index) => {
      const itemFailures = checkValidations(field.items.validations, item, field.items.type);
      itemFailures.forEach((failure) => {
        failures.push({ ...failure, detail: { ...failure.detail, itemIndex: index } });
      });
    });
  }

  return failures;
}

function getDefaultLocaleCode(locales) {
  const fallback = locales.find((locale) => locale.default);
  return fallback?.code || locales[0]?.code || null;
}

function validateEntriesAgainstField({
  entries,
  fieldId,
  currentField,
  newField,
  locales,
}) {
  const failures = [];
  const defaultLocale = getDefaultLocaleCode(locales);
  const becomingRequired = !currentField.required && newField.required === true;
  const losingLocalization = currentField.localized && newField.localized === false;

  for (const entry of entries) {
    const entryId = entry.sys?.id || '(unknown)';
    const fieldValues = entry.fields?.[fieldId];

    if (!fieldValues || typeof fieldValues !== 'object') {
      if (becomingRequired) {
        failures.push({
          entryId,
          locale: defaultLocale || '*',
          kind: 'required',
          detail: { reason: 'field missing while becoming required' },
        });
      }
      continue;
    }

    const localeCodes = Object.keys(fieldValues);

    if (becomingRequired) {
      const defaultValue = defaultLocale ? fieldValues[defaultLocale] : null;
      if (isEmpty(defaultValue)) {
        failures.push({
          entryId,
          locale: defaultLocale || '*',
          kind: 'required',
          detail: { reason: 'default locale value is empty' },
        });
      }
    }

    if (losingLocalization) {
      for (const code of localeCodes) {
        if (code !== defaultLocale && !isEmpty(fieldValues[code])) {
          failures.push({
            entryId,
            locale: code,
            kind: 'localized',
            detail: { reason: 'non-default locale has data; turning off localized would drop it' },
          });
        }
      }
    }

    for (const code of localeCodes) {
      const value = fieldValues[code];
      if (isEmpty(value)) {
        continue;
      }

      const valueFailures = checkValueForField(newField, value);
      for (const failure of valueFailures) {
        failures.push({ entryId, locale: code, ...failure });
      }
    }
  }

  return {
    ok: failures.length === 0,
    failures,
  };
}

function formatFailures(failures, limit = 10) {
  if (!failures || failures.length === 0) {
    return '';
  }

  const lines = failures.slice(0, limit).map((failure) => {
    const detailText = failure.detail ? ` ${JSON.stringify(failure.detail)}` : '';
    return `- entry ${failure.entryId} [${failure.locale}] failed ${failure.kind}${detailText}`;
  });

  if (failures.length > limit) {
    lines.push(`- ...and ${failures.length - limit} more`);
  }

  return lines.join('\n');
}

module.exports = {
  validateEntriesAgainstField,
  formatFailures,
};
