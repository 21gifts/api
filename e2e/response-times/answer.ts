/**
 * Reads what a later request needs out of an answer. Every route answers with
 * other fields, so an answer is unknown until it is read here.
 */

/** Names of fields and indexes of lists, from the outside in. */
type Path = Array<string | number>;

/**
 * Read a value.
 *
 * @param json - The answer, or a part of it.
 * @param path - Where the value is.
 * @returns The value, or undefined when the path does not lead to one.
 */
export function at(json: unknown, ...path: Path): unknown {
  let value = json;
  for (const key of path) {
    if (typeof value !== 'object' || value === null) {
      return undefined;
    }
    value = (value as Record<string | number, unknown>)[key];
  }
  return value;
}

/**
 * Read a text. A missing one is empty: the request that needs it is then
 * refused, and the record of the measurement shows that.
 *
 * @param json - The answer, or a part of it.
 * @param path - Where the text is.
 * @returns The text.
 */
export function text(json: unknown, ...path: Path): string {
  const value = at(json, ...path);
  return typeof value === 'string' || typeof value === 'number' ? String(value) : '';
}

/**
 * Read a list.
 *
 * @param json - The answer, or a part of it.
 * @param path - Where the list is.
 * @returns Its entries; none when there is no list.
 */
export function list(json: unknown, ...path: Path): unknown[] {
  const value = at(json, ...path);
  return Array.isArray(value) ? value : [];
}
