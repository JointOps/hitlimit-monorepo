/**
 * Whether a statement of the SQL stores returns rows: a SELECT, or any statement with
 * RETURNING (WITH ... RETURNING included). For clients that have one call for statements
 * that return rows and another for those that do not.
 */
export function returnsRows(text: string): boolean {
  return /^\s*SELECT\b/i.test(text) || /\bRETURNING\b/i.test(text)
}
