import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  exportInternalServiceJsonSchemas,
  exportPasswordRecoveryJsonSchemas,
} from '../src/auth/password-recovery.ts';

export interface ExportedJsonSchemaBundle {
  $schema: 'http://json-schema.org/draft-07/schema#';
  title: 'PasswordRecoveryBoundarySchemas';
  $defs: Record<string, unknown>;
}

export function buildCombinedDraft07Bundle(): ExportedJsonSchemaBundle {
  const pub = exportPasswordRecoveryJsonSchemas();
  const internal = exportInternalServiceJsonSchemas();
  return {
    $schema: 'http://json-schema.org/draft-07/schema#',
    title: 'PasswordRecoveryBoundarySchemas',
    $defs: {
      ...pub,
      ...internal,
    },
  };
}

export async function writeExportedSchemasBundle(outputPath?: string): Promise<string> {
  const defaultOut = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../generated/password-recovery.schemas.json'
  );
  const target = outputPath ?? defaultOut;
  await fs.mkdir(path.dirname(target), { recursive: true });
  const bundle = buildCombinedDraft07Bundle();
  await fs.writeFile(target, `${JSON.stringify(bundle, null, 2)}\n`, 'utf8');
  return target;
}

const isDirect =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirect) {
  const out = await writeExportedSchemasBundle(process.argv[2]);
  console.info(JSON.stringify({ exportedPath: out }));
}
