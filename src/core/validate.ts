/**
 * A dependency-free structural validator.
 *
 * Capabilities declare their input contract with a small schema description;
 * the kernel enforces it before a process is ever scheduled, so capability
 * handlers can treat their input as trusted and fully typed.
 */

import { KernelError } from './errors.js';

export type FieldType = 'string' | 'number' | 'integer' | 'boolean' | 'object' | 'array';

export interface FieldSchema {
  type: FieldType;
  required?: boolean;
  /** Applied to strings. */
  minLength?: number;
  maxLength?: number;
  /** Applied to numbers/integers. */
  min?: number;
  max?: number;
  /** Applied to arrays. */
  minItems?: number;
  maxItems?: number;
  /** Restricts the value to a fixed set. */
  enum?: readonly (string | number | boolean)[];
  /** Used when the field is absent. Implies the field is optional. */
  default?: unknown;
  /** Human-readable contract documentation surfaced by the registry. */
  description?: string;
}

export type ObjectSchema = Record<string, FieldSchema>;

function typeOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function checkType(field: string, schema: FieldSchema, value: unknown): void {
  const actual = typeOf(value);
  switch (schema.type) {
    case 'string':
      if (actual !== 'string') throw fieldError(field, `expected string, received ${actual}`);
      break;
    case 'boolean':
      if (actual !== 'boolean') throw fieldError(field, `expected boolean, received ${actual}`);
      break;
    case 'number':
      if (actual !== 'number' || !Number.isFinite(value as number)) {
        throw fieldError(field, `expected finite number, received ${actual}`);
      }
      break;
    case 'integer':
      if (actual !== 'number' || !Number.isInteger(value as number)) {
        throw fieldError(field, `expected integer, received ${actual}`);
      }
      break;
    case 'array':
      if (actual !== 'array') throw fieldError(field, `expected array, received ${actual}`);
      break;
    case 'object':
      if (actual !== 'object') throw fieldError(field, `expected object, received ${actual}`);
      break;
  }
}

function fieldError(field: string, reason: string): KernelError {
  return new KernelError('E_BAD_REQUEST', `Invalid field "${field}": ${reason}`, {
    details: { field, reason },
  });
}

function checkConstraints(field: string, schema: FieldSchema, value: unknown): void {
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      throw fieldError(field, `must be at least ${schema.minLength} characters`);
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      throw fieldError(field, `must be at most ${schema.maxLength} characters`);
    }
  }
  if (typeof value === 'number') {
    if (schema.min !== undefined && value < schema.min) {
      throw fieldError(field, `must be >= ${schema.min}`);
    }
    if (schema.max !== undefined && value > schema.max) {
      throw fieldError(field, `must be <= ${schema.max}`);
    }
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      throw fieldError(field, `must contain at least ${schema.minItems} items`);
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      throw fieldError(field, `must contain at most ${schema.maxItems} items`);
    }
  }
  if (schema.enum && !schema.enum.includes(value as string | number | boolean)) {
    throw fieldError(field, `must be one of: ${schema.enum.join(', ')}`);
  }
}

/**
 * Validates `input` against `schema`, applying defaults. Unknown keys are
 * rejected so that typos surface immediately instead of being silently ignored.
 */
export function validateObject(
  schema: ObjectSchema,
  input: unknown,
  options: { allowUnknown?: boolean } = {},
): Record<string, unknown> {
  if (input === undefined || input === null) input = {};
  if (typeOf(input) !== 'object') {
    throw KernelError.badRequest('Input must be a JSON object', { received: typeOf(input) });
  }
  const source = input as Record<string, unknown>;
  const out: Record<string, unknown> = {};

  if (!options.allowUnknown) {
    const known = new Set(Object.keys(schema));
    const unknown = Object.keys(source).filter((k) => !known.has(k));
    if (unknown.length > 0) {
      throw KernelError.badRequest(`Unknown field(s): ${unknown.join(', ')}`, { unknown });
    }
  }

  for (const [field, fieldSchema] of Object.entries(schema)) {
    const value = source[field];
    if (value === undefined) {
      if (fieldSchema.default !== undefined) {
        out[field] = fieldSchema.default;
        continue;
      }
      if (fieldSchema.required) {
        throw fieldError(field, 'is required');
      }
      continue;
    }
    checkType(field, fieldSchema, value);
    checkConstraints(field, fieldSchema, value);
    out[field] = value;
  }

  if (options.allowUnknown) {
    for (const [k, v] of Object.entries(source)) {
      if (!(k in schema)) out[k] = v;
    }
  }

  return out;
}

/** Parses a JSON request body, converting malformed payloads into 400s. */
export async function parseJsonBody(request: Request): Promise<unknown> {
  const contentType = request.headers.get('content-type') ?? '';
  if (contentType && !contentType.includes('application/json')) {
    throw KernelError.badRequest('Content-Type must be application/json', { contentType });
  }
  const raw = await request.text();
  if (raw.trim() === '') return {};
  try {
    return JSON.parse(raw) as unknown;
  } catch (err) {
    throw KernelError.badRequest('Request body is not valid JSON', {
      reason: err instanceof Error ? err.message : String(err),
    });
  }
}
