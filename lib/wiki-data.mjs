import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import path from 'node:path';

export function validateExport(checkout, data) {
    const require = createRequire(path.resolve(checkout, 'package.json'));
    const current = 'scripts/checks/check_dataset.cjs';
    // Immutable candidates may still point to the last pre-migration exporter.
    const validation = existsSync(path.resolve(checkout, current)) ? current : 'scripts/deployment/upload_data.cjs';
    require('./' + validation).validateDataset(data);
}
