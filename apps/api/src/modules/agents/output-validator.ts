import Ajv, { ValidateFunction } from 'ajv';

/**
 * JSON Schema validation for agent inputs, outputs and tool arguments.
 * Compiled validators are cached by schema content (versions are immutable,
 * so a given schema never changes meaning).
 *
 * `strict` catches schema authoring mistakes; `allErrors` gives the model a
 * complete list of problems in a repair attempt.
 */
const ajv = new Ajv({ allErrors: true, strict: true, allowUnionTypes: true });
const cache = new Map<string, ValidateFunction>();

export function validateAgainst(schema: object, value: unknown): { valid: true } | { valid: false; errors: string[] } {
  const key = JSON.stringify(schema);
  let fn = cache.get(key);
  if (!fn) {
    fn = ajv.compile(schema);
    cache.set(key, fn);
  }
  if (fn(value)) return { valid: true };
  const errors = (fn.errors ?? []).slice(0, 20).map((e) => {
    const where = e.instancePath || '(root)';
    const extra = e.keyword === 'additionalProperties' ? ` "${(e.params as { additionalProperty: string }).additionalProperty}"` : '';
    return `${where} ${e.message ?? 'is invalid'}${extra}`;
  });
  return { valid: false, errors };
}
