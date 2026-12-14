import path from 'node:path';
import { REPO_ROOT } from '../../../engine/render/lib/qa-profiles.mjs';

export { REPO_ROOT, AUTHORITATIVE, BUILTIN_SOURCE, loadProfiles, resolveProfile, parseFps, fpsOf } from '../../../engine/render/lib/qa-profiles.mjs';
export const QA_DIR = path.join(REPO_ROOT, 'tools/qa');
