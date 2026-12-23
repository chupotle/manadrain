import { CATALOG_SCHEMA_VERSION, type CatalogManifest } from '@manadrain/core';
import { DEFAULT_USER_AGENT } from './utils.js';

export const CATALOG_BUILDER_USER_AGENT = DEFAULT_USER_AGENT;

export interface CatalogBuildSummary {
  schemaVersion: number;
  manifest: CatalogManifest;
}

export function getCatalogSchemaVersion(): number {
  return CATALOG_SCHEMA_VERSION;
}

export * from './utils.js';
export * from './normalize.js';
export * from './fetchers/index.js';
export * from './verifySnapshot.js';
export * from './artHashBuilder.js';
export * from './fullCardHashBuilder.js';
export * from './seedArtHashes.js';
export * from './buildSnapshot.js';
export * from './cli.js';
