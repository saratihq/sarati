import type { Client } from 'pg';

/** Every text, json, uuid and array column of `public` holding `needle`, as table.column. */
export async function columnsHolding(db: Pick<Client, 'query'>, needle: string): Promise<string[]> {
  const { rows: columns } = await db.query<{ table_name: string; column_name: string }>(
    `SELECT c.table_name, c.column_name FROM information_schema.columns c
       JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
      WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE'
        AND c.data_type IN ('text', 'character varying', 'json', 'jsonb', 'uuid', 'ARRAY')
      ORDER BY 1, 2`,
  );
  const found: string[] = [];
  for (const { table_name, column_name } of columns) {
    const { rows } = await db.query(
      `SELECT 1 FROM "${table_name}" WHERE position(lower($1) in lower("${column_name}"::text)) > 0 LIMIT 1`,
      [needle],
    );
    if (rows.length > 0) found.push(`${table_name}.${column_name}`);
  }
  return found;
}
