/**
 * E2E Test Utilities
 *
 * Shared utilities for testing klados workers against the Arke API.
 */

// =============================================================================
// Configuration
// =============================================================================

export const ARKE_API_BASE = process.env.ARKE_API_BASE || 'https://arke-v1.arke.institute';
export const ARKE_USER_KEY = process.env.ARKE_USER_KEY;
export const NETWORK = process.env.ARKE_NETWORK || 'test';

// =============================================================================
// Types
// =============================================================================

export interface Entity {
  id: string;
  type: string;
  cid: string;
  properties: Record<string, unknown>;
}

export interface Collection {
  id: string;
  type: 'collection';
  properties: {
    label: string;
    description?: string;
  };
}

export interface InvokeResult {
  status: 'started' | 'rejected' | 'pending_confirmation';
  job_id?: string;
  job_collection?: string;
  klados_id?: string;
  error?: string;
  message?: string;
}

// =============================================================================
// API Client
// =============================================================================

export async function apiRequest<T>(
  method: string,
  path: string,
  body?: Record<string, unknown>
): Promise<T> {
  if (!ARKE_USER_KEY) {
    throw new Error('ARKE_USER_KEY environment variable is required');
  }

  const url = `${ARKE_API_BASE}${path}`;
  const headers: Record<string, string> = {
    'Authorization': `ApiKey ${ARKE_USER_KEY}`,
    'Content-Type': 'application/json',
    'X-Arke-Network': NETWORK,
  };

  const response = await fetch(url, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });

  const text = await response.text();
  let data: T;

  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`Invalid JSON response: ${text}`);
  }

  if (!response.ok) {
    throw new Error(`API error: ${response.status} - ${text}`);
  }

  return data;
}

// =============================================================================
// Entity Operations
// =============================================================================

export async function createEntity(
  type: string,
  properties: Record<string, unknown>,
  collection?: string
): Promise<Entity> {
  const body: Record<string, unknown> = { type, properties };
  if (collection) {
    body.collection = collection;
  }

  return apiRequest<Entity>('POST', '/entities', body);
}

export async function getEntity(id: string): Promise<Entity> {
  return apiRequest<Entity>('GET', `/entities/${id}`);
}

export async function deleteEntity(id: string): Promise<void> {
  await apiRequest('DELETE', `/entities/${id}`);
}

// =============================================================================
// Collection Operations
// =============================================================================

export async function createCollection(
  label: string,
  description?: string
): Promise<Collection> {
  // Use POST /collections (not POST /entities) to get proper owner permissions
  return apiRequest<Collection>('POST', '/collections', {
    label,
    description,
  });
}

// =============================================================================
// Klados Operations
// =============================================================================

export interface InvokeKladosOptions {
  /** Klados ID to invoke */
  kladosId: string;
  /** Collection for permission scope (required) */
  targetCollection: string;
  /** Single entity to process (for cardinality: 'one') */
  targetEntity?: string;
  /** Multiple entities to process (for cardinality: 'many') */
  targetEntities?: string[];
  /** Job collection for logs */
  jobCollection: string;
  /** Execute (true) or preview (false) */
  confirm: boolean;
  /** Optional input data */
  input?: Record<string, unknown>;
}

export async function invokeKlados(options: InvokeKladosOptions): Promise<InvokeResult> {
  const body: Record<string, unknown> = {
    target_collection: options.targetCollection,
    job_collection: options.jobCollection,
    confirm: options.confirm,
  };

  if (options.targetEntity) {
    body.target_entity = options.targetEntity;
  }

  if (options.targetEntities) {
    body.target_entities = options.targetEntities;
  }

  if (options.input) {
    body.input = options.input;
  }

  return apiRequest<InvokeResult>('POST', `/kladoi/${options.kladosId}/invoke`, body);
}

// =============================================================================
// Helpers
// =============================================================================

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function log(message: string, data?: Record<string, unknown>): void {
  const timestamp = new Date().toISOString().split('T')[1].split('.')[0];
  if (data) {
    console.log(`[${timestamp}] ${message}`, JSON.stringify(data, null, 2));
  } else {
    console.log(`[${timestamp}] ${message}`);
  }
}
