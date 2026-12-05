import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { exportProfilePasswordJsonSchemas } from '../src/auth/profile.ts';

export const DEFAULT_JSON_SCHEMA_OUT_DIR = fileURLToPath(
  new URL('../generated/jsonschema', import.meta.url)
);

function sortJsonKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortJsonKeys);
  }
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[key] = sortJsonKeys((value as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return value;
}

export function formatProfilePasswordJsonSchema(name: string, schemaObj: unknown): string {
  const normalized = sortJsonKeys({
    $id: `https://contracts.cinora.local/a04/draft-07/${name}.json`,
    ...(schemaObj as Record<string, unknown>),
  });
  return `${JSON.stringify(normalized, null, 2)}\n`;
}

export async function writeProfilePasswordJsonSchemas(
  outDir: string = DEFAULT_JSON_SCHEMA_OUT_DIR
): Promise<readonly string[]> {
  const schemas = exportProfilePasswordJsonSchemas();
  const names = Object.keys(schemas).sort();
  await fs.mkdir(outDir, { recursive: true });

  const expectedFiles = new Set(names.map((name) => `${name}.json`));
  const existing = await fs.readdir(outDir).catch(() => [] as string[]);
  for (const entry of existing) {
    if (entry.endsWith('.json') && !expectedFiles.has(entry)) {
      await fs.unlink(path.join(outDir, entry));
    }
  }

  for (const name of names) {
    const schemaObj = schemas[name as keyof typeof schemas];
    const filePath = path.join(outDir, `${name}.json`);
    await fs.writeFile(filePath, formatProfilePasswordJsonSchema(name, schemaObj), 'utf8');
  }

  return names;
}

const isEntrypoint =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  const outArgIndex = process.argv.indexOf('--out-dir');
  const outDir =
    outArgIndex >= 0 && process.argv[outArgIndex + 1]
      ? path.resolve(process.argv[outArgIndex + 1]!)
      : DEFAULT_JSON_SCHEMA_OUT_DIR;
  const exported = await writeProfilePasswordJsonSchemas(outDir);
  console.info(JSON.stringify({ exportedCount: exported.length, outDir, schemas: exported }));
}
