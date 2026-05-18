const MANAGEMENT_CONTENT_TYPE = 'application/vnd.contentful.management.v1+json';

class CmaRequestError extends Error {
  constructor(message, { status, details, requestId, method, url } = {}) {
    super(message);
    this.name = 'CmaRequestError';
    this.status = status;
    this.details = details;
    this.requestId = requestId;
    this.method = method;
    this.url = url;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function stripSys(resource) {
  if (!resource || typeof resource !== 'object') {
    return resource;
  }

  const { sys: _sys, ...rest } = resource;
  return rest;
}

class CmaClient {
  constructor({ token, spaceId, environmentId, host = 'api.contentful.com' }) {
    if (!globalThis.fetch) {
      throw new Error('This CLI requires Node.js 18+ (global fetch is unavailable).');
    }

    this.token = String(token || '')
      .trim()
      .replace(/^Bearer\s+/i, '');
    this.spaceId = spaceId;
    this.environmentId = environmentId;
    this.host = host;
    this.baseUrl = `https://${host}`;
    this.maxRetries = 4;
  }

  get environmentPath() {
    return `/spaces/${this.spaceId}/environments/${this.environmentId}`;
  }

  buildUrl(path, query) {
    const url = new URL(path, this.baseUrl);

    if (query && typeof query === 'object') {
      for (const [key, value] of Object.entries(query)) {
        if (value === undefined || value === null) {
          continue;
        }

        url.searchParams.set(key, String(value));
      }
    }

    return url;
  }

  async request(method, path, { query, body, version, headers = {}, retryCount = 0 } = {}) {
    const url = this.buildUrl(path, query);
    const requestHeaders = {
      Authorization: `Bearer ${this.token}`,
      'Content-Type': MANAGEMENT_CONTENT_TYPE,
      ...headers,
    };

    if (version !== undefined && version !== null) {
      requestHeaders['X-Contentful-Version'] = String(version);
    }

    const response = await fetch(url, {
      method,
      headers: requestHeaders,
      body: body === undefined ? undefined : JSON.stringify(body),
    });

    const requestId = response.headers.get('x-contentful-request-id') || undefined;
    const contentType = response.headers.get('content-type') || '';

    const isJsonLikeResponse = /(^|[;\s])application\/json\b|\+json\b/i.test(contentType);
    let payload;
    if (isJsonLikeResponse) {
      payload = await response.json().catch(() => null);
    } else {
      const textPayload = await response.text().catch(() => null);
      if (typeof textPayload === 'string') {
        const trimmed = textPayload.trim();
        if (
          (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
          (trimmed.startsWith('[') && trimmed.endsWith(']'))
        ) {
          try {
            payload = JSON.parse(trimmed);
          } catch {
            payload = textPayload;
          }
        } else {
          payload = textPayload;
        }
      } else {
        payload = textPayload;
      }
    }

    if (response.status === 429 && retryCount < this.maxRetries) {
      const retryAfterHeader = response.headers.get('x-contentful-ratelimit-reset') || '1';
      const retryAfterSeconds = Number.parseFloat(retryAfterHeader);
      const waitMs = Number.isFinite(retryAfterSeconds)
        ? Math.max(1000, retryAfterSeconds * 1000)
        : 1000;
      await sleep(waitMs);
      return this.request(method, path, {
        query,
        body,
        version,
        headers,
        retryCount: retryCount + 1,
      });
    }

    if (!response.ok) {
      const message =
        (payload && typeof payload === 'object' && (payload.message || payload.details?.errors?.[0]?.details)) ||
        `CMA request failed with HTTP ${response.status}`;

      throw new CmaRequestError(message, {
        status: response.status,
        details: payload,
        requestId,
        method,
        url: url.toString(),
      });
    }

    return payload;
  }

  async getSpace() {
    return this.request('GET', `/spaces/${this.spaceId}`);
  }

  async getEnvironment() {
    return this.request('GET', `${this.environmentPath}`);
  }

  async getContentTypesPage({ limit = 100, skip = 0 } = {}) {
    return this.request('GET', `${this.environmentPath}/content_types`, {
      query: { limit, skip },
    });
  }

  async getAllContentTypes() {
    const limit = 100;
    let skip = 0;
    let total = Number.POSITIVE_INFINITY;
    const items = [];

    while (skip < total) {
      const page = await this.getContentTypesPage({ limit, skip });
      total = page.total ?? 0;
      items.push(...(page.items || []));
      skip += limit;

      if (!page.items || page.items.length === 0) {
        break;
      }
    }

    return items;
  }

  async getContentType(contentTypeId) {
    return this.request('GET', `${this.environmentPath}/content_types/${contentTypeId}`);
  }

  async updateContentType(contentTypeId, payload, version) {
    return this.request('PUT', `${this.environmentPath}/content_types/${contentTypeId}`, {
      body: payload,
      version,
    });
  }

  async publishContentType(contentTypeId, version) {
    return this.request('PUT', `${this.environmentPath}/content_types/${contentTypeId}/published`, {
      version,
    });
  }

  async getEditorInterface(contentTypeId) {
    return this.request('GET', `${this.environmentPath}/content_types/${contentTypeId}/editor_interface`);
  }

  async updateEditorInterface(contentTypeId, payload, version) {
    return this.request('PUT', `${this.environmentPath}/content_types/${contentTypeId}/editor_interface`, {
      body: payload,
      version,
    });
  }

  async getAllLocales() {
    // Locales are supported with and without explicit environment path, so we try environment first.
    try {
      const data = await this.request('GET', `${this.environmentPath}/locales`, {
        query: { limit: 1000 },
      });
      return data.items || [];
    } catch (error) {
      if (!(error instanceof CmaRequestError) || (error.status !== 404 && error.status !== 400)) {
        throw error;
      }

      const fallback = await this.request('GET', `/spaces/${this.spaceId}/locales`, {
        query: { limit: 1000 },
      });
      return fallback.items || [];
    }
  }

  async getEntriesPage(contentTypeId, { limit = 100, skip = 0 } = {}) {
    return this.request('GET', `${this.environmentPath}/entries`, {
      query: {
        content_type: contentTypeId,
        limit,
        skip,
        order: 'sys.id',
      },
    });
  }

  async getAllEntries(contentTypeId) {
    const limit = 100;
    let skip = 0;
    let total = Number.POSITIVE_INFINITY;
    const items = [];

    while (skip < total) {
      const page = await this.getEntriesPage(contentTypeId, { limit, skip });
      total = page.total ?? 0;
      items.push(...(page.items || []));
      skip += limit;

      if (!page.items || page.items.length === 0) {
        break;
      }
    }

    return items;
  }

  async getEntry(entryId) {
    return this.request('GET', `${this.environmentPath}/entries/${entryId}`);
  }

  async updateEntry(entryId, payload, version) {
    return this.request('PUT', `${this.environmentPath}/entries/${entryId}`, {
      body: payload,
      version,
    });
  }

  async publishEntry(entryId, version) {
    return this.request('PUT', `${this.environmentPath}/entries/${entryId}/published`, {
      version,
    });
  }

  async getAppInstallations() {
    const data = await this.request('GET', `${this.environmentPath}/app_installations`, {
      query: { limit: 1000 },
    });

    return data.items || [];
  }

  async getAppDefinitions(spacePayload) {
    try {
      const data = await this.request('GET', `/spaces/${this.spaceId}/app_definitions`, {
        query: { limit: 1000 },
      });
      return data.items || [];
    } catch (error) {
      if (!(error instanceof CmaRequestError) || (error.status !== 404 && error.status !== 403)) {
        throw error;
      }

      const orgId = spacePayload?.sys?.organization?.sys?.id;
      if (!orgId) {
        throw error;
      }

      const data = await this.request('GET', `/organizations/${orgId}/app_definitions`, {
        query: { limit: 1000 },
      });
      return data.items || [];
    }
  }
}

module.exports = {
  CmaClient,
  CmaRequestError,
  stripSys,
};
