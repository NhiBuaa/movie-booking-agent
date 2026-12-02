import type { TypesenseIndexWriter } from './publication-projector.ts';

export interface ScopedPatchFilterParams {
  movieId: string;
  catalogVersion: number;
  contentHash: string;
  targetGeneration: number;
  modelName: string;
  preprocessVersion: string;
  vectorSpace: string;
}

export function createScopedVectorPatchFilter(
  params: ScopedPatchFilterParams,
): string {
  return [
    `id:=${params.movieId}`,
    `catalog_version:=${params.catalogVersion}`,
    `content_hash:=${params.contentHash}`,
    `target_generation:=${params.targetGeneration}`,
    `model_name:=${params.modelName}`,
    `preprocess_version:=${params.preprocessVersion}`,
    `vector_space:=${params.vectorSpace}`,
    `is_tombstone:=false`,
  ].join(' && ');
}

export class HttpTypesenseIndexWriter implements TypesenseIndexWriter {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly collectionPrefix: string;

  constructor(options: {
    baseUrl: string;
    apiKey: string;
    collectionPrefix?: string;
  }) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.apiKey = options.apiKey;
    this.collectionPrefix = options.collectionPrefix ?? 'd01_dev';
  }

  private collectionName(generation: number): string {
    return `${this.collectionPrefix}_movies_search_g${generation}`;
  }

  private aliasName(): string {
    return `${this.collectionPrefix}_movies_search`;
  }

  async ensureCollection(generation: number, vectorDim: number): Promise<void> {
    const colName = this.collectionName(generation);
    const check = await fetch(`${this.baseUrl}/collections/${encodeURIComponent(colName)}`, {
      method: 'GET',
      headers: { 'x-typesense-api-key': this.apiKey },
      signal: AbortSignal.timeout(2500),
    });
    if (check.ok) return;

    const createRes = await fetch(`${this.baseUrl}/collections`, {
      method: 'POST',
      headers: {
        'x-typesense-api-key': this.apiKey,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        name: colName,
        fields: [
          { name: 'id', type: 'string' },
          { name: 'slug', type: 'string' },
          { name: 'title', type: 'string', locale: 'vi' },
          { name: 'aliases', type: 'string[]', locale: 'vi' },
          { name: 'genres', type: 'string[]', facet: true },
          { name: 'formats', type: 'string[]', facet: true },
          { name: 'synopsis', type: 'string', optional: true },
          { name: 'release_status', type: 'string', facet: true },
          { name: 'catalog_version', type: 'int64' },
          { name: 'content_hash', type: 'string' },
          { name: 'target_generation', type: 'int64' },
          { name: 'model_name', type: 'string' },
          { name: 'preprocess_version', type: 'string' },
          { name: 'vector_space', type: 'string' },
          { name: 'is_tombstone', type: 'bool', facet: true },
          { name: 'embedding', type: 'float[]', num_dim: vectorDim, optional: true },
        ],
      }),
      signal: AbortSignal.timeout(3000),
    });
    if (!createRes.ok && createRes.status !== 409) {
      throw new Error(`Typesense collection creation failed: HTTP ${createRes.status}`);
    }
  }

  async upsertBaseDocument(doc: {
    movieId: string;
    slug: string;
    title: string;
    aliases: string[];
    genres: string[];
    formats: string[];
    synopsis: string;
    releaseStatus: string;
    catalogVersion: number;
    contentHash: string;
    targetGeneration: number;
    modelName: string;
    preprocessVersion: string;
    vectorSpace: string;
    isTombstone: boolean;
  }): Promise<void> {
    const colName = this.collectionName(doc.targetGeneration);
    // Monotonic version guard against stale doc resurrection after a tombstone/newer version.
    const existingRes = await fetch(
      `${this.baseUrl}/collections/${encodeURIComponent(colName)}/documents/${encodeURIComponent(doc.movieId)}`,
      {
        method: 'GET',
        headers: { 'x-typesense-api-key': this.apiKey },
        signal: AbortSignal.timeout(2000),
      },
    );
    if (existingRes.ok) {
      const existingDoc = (await existingRes.json()) as {
        catalog_version?: number;
        is_tombstone?: boolean;
      };
      if (
        typeof existingDoc.catalog_version === 'number' &&
        (existingDoc.catalog_version > doc.catalogVersion ||
          (existingDoc.catalog_version === doc.catalogVersion &&
            existingDoc.is_tombstone === true &&
            !doc.isTombstone))
      ) {
        return;
      }
    }

    const res = await fetch(
      `${this.baseUrl}/collections/${encodeURIComponent(colName)}/documents?action=upsert`,
      {
        method: 'POST',
        headers: {
          'x-typesense-api-key': this.apiKey,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          id: doc.movieId,
          slug: doc.slug,
          title: doc.title,
          aliases: doc.aliases,
          genres: doc.genres,
          formats: doc.formats,
          synopsis: doc.synopsis,
          release_status: doc.releaseStatus,
          catalog_version: doc.catalogVersion,
          content_hash: doc.contentHash,
          target_generation: doc.targetGeneration,
          model_name: doc.modelName,
          preprocess_version: doc.preprocessVersion,
          vector_space: doc.vectorSpace,
          is_tombstone: doc.isTombstone,
        }),
        signal: AbortSignal.timeout(2500),
      },
    );
    if (!res.ok) {
      throw new Error(`Typesense upsert failed: HTTP ${res.status}`);
    }
  }

  async patchVectorIfMatching(params: {
    movieId: string;
    catalogVersion: number;
    contentHash: string;
    targetGeneration: number;
    modelName: string;
    preprocessVersion: string;
    vectorSpace: string;
    embedding: number[];
  }): Promise<{ numUpdated: number }> {
    const colName = this.collectionName(params.targetGeneration);
    const filterBy = createScopedVectorPatchFilter(params);
    const res = await fetch(
      `${this.baseUrl}/collections/${encodeURIComponent(colName)}/documents?filter_by=${encodeURIComponent(filterBy)}`,
      {
        method: 'PATCH',
        headers: {
          'x-typesense-api-key': this.apiKey,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ embedding: params.embedding }),
        signal: AbortSignal.timeout(2500),
      },
    );
    if (!res.ok) {
      throw new Error(`Typesense scoped PATCH failed: HTTP ${res.status}`);
    }
    const json = (await res.json()) as { num_updated?: number };
    return { numUpdated: json.num_updated ?? 0 };
  }

  async deleteDocument(movieId: string, targetGeneration: number): Promise<void> {
    const colName = this.collectionName(targetGeneration);
    const res = await fetch(
      `${this.baseUrl}/collections/${encodeURIComponent(colName)}/documents/${encodeURIComponent(movieId)}`,
      {
        method: 'DELETE',
        headers: { 'x-typesense-api-key': this.apiKey },
        signal: AbortSignal.timeout(2500),
      },
    );
    if (!res.ok && res.status !== 404) {
      throw new Error(`Typesense delete failed: HTTP ${res.status}`);
    }
  }

  async countCollectionDocs(generation: number): Promise<number> {
    const colName = this.collectionName(generation);
    const res = await fetch(
      `${this.baseUrl}/collections/${encodeURIComponent(colName)}`,
      {
        method: 'GET',
        headers: { 'x-typesense-api-key': this.apiKey },
        signal: AbortSignal.timeout(2500),
      },
    );
    if (!res.ok) return 0;
    const json = (await res.json()) as { num_documents?: number };
    return json.num_documents ?? 0;
  }

  async swapAlias(targetCollectionName: string): Promise<void> {
    const res = await fetch(
      `${this.baseUrl}/aliases/${encodeURIComponent(this.aliasName())}`,
      {
        method: 'PUT',
        headers: {
          'x-typesense-api-key': this.apiKey,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ collection_name: targetCollectionName }),
        signal: AbortSignal.timeout(2500),
      },
    );
    if (!res.ok) {
      throw new Error(`Typesense alias swap failed: HTTP ${res.status}`);
    }
  }

  async dropCollection(collectionName: string): Promise<void> {
    const res = await fetch(
      `${this.baseUrl}/collections/${encodeURIComponent(collectionName)}`,
      {
        method: 'DELETE',
        headers: { 'x-typesense-api-key': this.apiKey },
        signal: AbortSignal.timeout(2500),
      },
    );
    if (!res.ok && res.status !== 404) {
      throw new Error(`Typesense collection drop failed: HTTP ${res.status}`);
    }
  }
}
