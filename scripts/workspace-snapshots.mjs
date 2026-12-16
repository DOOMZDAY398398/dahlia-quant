import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

export const WORKSPACE_ROOT = fileURLToPath(new URL('../', import.meta.url));

// SQLite releases the inter-process lock even if a CLI process is terminated.
// Callbacks must be synchronous and must not take this lock a second time.
export function withWorkspaceWrite(fn, root = WORKSPACE_ROOT) {
  const key = createHash('sha256').update(fs.realpathSync(root)).digest('hex');
  const db = new DatabaseSync(path.join(os.tmpdir(), `quant-hub-${key}.sqlite`));
  try {
    db.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
    const result = fn();
    db.exec('COMMIT');
    return result;
  } finally {
    db.close();
  }
}

export function writeFileAtomic(filePath, content) {
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { encoding: 'utf8', flag: 'wx' });
    fs.renameSync(tmp, filePath);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function scriptJson(data) {
  // Prevent embedded text from closing the script or colliding with a marker.
  return JSON.stringify(data).replace(/[</\u2028\u2029]/g, (c) =>
    ({ '<': '\\u003c', '/': '\\u002f', '\u2028': '\\u2028', '\u2029': '\\u2029' })[c]);
}

// Call under withWorkspaceWrite. Update all markers in a single HTML rename.
export function patchHtmlSnapshots(filePath, snapshots, { requireAll = false } = {}) {
  if (!fs.existsSync(filePath)) return 0;
  let html = fs.readFileSync(filePath, 'utf8');
  let count = 0;
  for (const [name, data] of Object.entries(snapshots)) {
    const start = `/* ${name}_SNAPSHOT_START */`;
    const end = `/* ${name}_SNAPSHOT_END */`;
    const offset = html.indexOf(start);
    if (offset < 0) continue;
    const from = offset + start.length;
    const to = html.indexOf(end, from);
    if (to < 0) continue;
    html = html.slice(0, from) + scriptJson(data) + html.slice(to);
    count++;
  }
  if (requireAll && count !== Object.keys(snapshots).length) return 0;
  if (count) writeFileAtomic(filePath, html);
  return count;
}
