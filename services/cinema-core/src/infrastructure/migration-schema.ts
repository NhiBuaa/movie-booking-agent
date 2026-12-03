import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';

export function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

// Compare structural catalog data without OIDs, ownership, or row counts. Keep
// explicit ordering and use the same search_path for PostgreSQL's deparsers.
export async function inspectMigrationSchema(
  client: PoolClient,
  tables: readonly string[],
  routines: readonly string[] = [],
) {
  const { rows } = await client.query(`
    SELECT c.relname AS name, c.relkind, c.relpersistence, c.relrowsecurity,
           c.relforcerowsecurity, c.relispartition,
      ARRAY(SELECT json_build_array(a.attname, format_type(a.atttypid, a.atttypmod),
                    a.attnotnull, a.attidentity, a.attgenerated,
                    pg_get_expr(d.adbin, d.adrelid), col.collname)
            FROM pg_attribute a
            LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
            LEFT JOIN pg_collation col ON col.oid = a.attcollation
            WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
            ORDER BY a.attname COLLATE "C") AS columns,
      ARRAY(SELECT json_build_array(co.conname, pg_get_constraintdef(co.oid), co.convalidated)
            FROM pg_constraint co WHERE co.conrelid = c.oid
            ORDER BY co.conname COLLATE "C") AS constraints,
      ARRAY(SELECT json_build_array(pg_get_indexdef(i.indexrelid), i.indisvalid, i.indisready, i.indislive)
            FROM pg_index i JOIN pg_class idx ON idx.oid = i.indexrelid
            WHERE i.indrelid = c.oid ORDER BY idx.relname COLLATE "C") AS indexes,
      ARRAY(SELECT json_build_array(pg_get_triggerdef(t.oid), t.tgenabled)
            FROM pg_trigger t WHERE t.tgrelid = c.oid AND NOT t.tgisinternal
            ORDER BY t.tgname COLLATE "C") AS triggers,
      ARRAY(SELECT p.polname FROM pg_policy p WHERE p.polrelid = c.oid
            ORDER BY p.polname COLLATE "C") AS policies
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = ANY($1::text[])
    ORDER BY c.relname COLLATE "C"
  `, [tables]);
  if (routines.length === 0) return rows.length === 0 ? undefined : sha256(JSON.stringify(rows));

  const { rows: definitions } = await client.query(`
    SELECT p.proname AS name, p.prokind AS kind, pg_get_function_identity_arguments(p.oid) AS arguments,
           CASE WHEN p.prokind <> 'a' THEN pg_get_functiondef(p.oid) END AS definition
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = ANY($1::text[])
    ORDER BY p.proname COLLATE "C", pg_get_function_identity_arguments(p.oid) COLLATE "C"
  `, [routines]);
  if (rows.length === 0 && definitions.length === 0) return undefined;
  return sha256(JSON.stringify({ tables: rows, routines: definitions }));
}
