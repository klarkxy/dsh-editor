import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY_DOCS = ['README.md', 'AGENTS.md', 'docs/README.md'];

function stripCode(md) {
  const lines = md.split(/\r?\n/);
  const out = [];
  let fence = null;
  for (const line of lines) {
    const trimmed = line.trimStart();
    if (!fence) {
      const m = trimmed.match(/^(`{3,}|~{3,})/);
      if (m) {
        fence = m[1][0].repeat(m[1].length);
        out.push('');
        continue;
      }
      out.push(line.replace(/`+[^`]*`+/g, ''));
    } else {
      if (trimmed.startsWith(fence) && trimmed.slice(fence.length).trim() === '') {
        fence = null;
      }
      out.push('');
    }
  }
  return out.join('\n');
}

function slugifyHeading(text) {
  return text
    .trim()
    .toLowerCase()
    .replace(/<[^>]+>/g, '')
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/g, '-');
}

function collectAnchors(md) {
  const cleaned = stripCode(md);
  const anchors = new Set();
  const seen = new Map();
  for (const line of cleaned.split(/\r?\n/)) {
    const h = line.match(/^#{1,6}\s+(.+?)\s*#*$/);
    if (h) {
      const base = slugifyHeading(h[1]);
      if (base) {
        const count = seen.get(base) ?? 0;
        seen.set(base, count + 1);
        anchors.add(count === 0 ? base : `${base}-${count}`);
      }
    }
    for (const a of line.matchAll(/<a\s+[^>]*?(?:id|name)=["']([^"']+)["']/gi)) {
      anchors.add(a[1].toLowerCase());
    }
  }
  return anchors;
}

function extractTargets(md) {
  const cleaned = stripCode(md);
  const targets = [];
  for (const m of cleaned.matchAll(/\[!\[[^\]]*\]\(([^)]+)\)\]\(([^)]+)\)/g)) {
    targets.push(m[1], m[2]);
  }
  const withoutNested = cleaned.replace(/\[!\[[^\]]*\]\([^)]+\)\]\([^)]+\)/g, '');
  for (const m of withoutNested.matchAll(/!?\[[^\]]*\]\(([^)]+)\)/g)) {
    targets.push(m[1]);
  }
  for (const m of cleaned.matchAll(/^\s*\[[^\]]+\]:\s*(\S+)/gm)) {
    targets.push(m[1]);
  }
  for (const m of cleaned.matchAll(/\b(?:src|href)=["']([^"']+)["']/gi)) {
    targets.push(m[1]);
  }
  return targets;
}

function normalizeTarget(raw) {
  let t = raw.trim();
  if (t.startsWith('<') && t.endsWith('>')) t = t.slice(1, -1).trim();
  const spaceIdx = t.search(/\s/);
  if (spaceIdx !== -1) t = t.slice(0, spaceIdx);
  return t;
}

export function runDocChecks(root = DEFAULT_ROOT) {
  const errors = [];
  const anchorCache = new Map();
  const getAnchors = (absPath) => {
    if (!anchorCache.has(absPath)) {
      anchorCache.set(absPath, collectAnchors(readFileSync(absPath, 'utf8')));
    }
    return anchorCache.get(absPath);
  };

  for (const rel of ENTRY_DOCS) {
    const abs = join(root, rel);
    if (!existsSync(abs)) {
      errors.push(`Missing doc file: ${rel}`);
      continue;
    }
    const raw = readFileSync(abs, 'utf8');
    if (raw.includes('\r')) {
      errors.push(`${rel}: contains CRLF line endings (LF required)`);
    }

    for (const rawTarget of extractTargets(raw)) {
      const target = normalizeTarget(rawTarget);
      if (!target || /^(?:https?:|mailto:|tel:|data:)/i.test(target)) continue;
      if (target.includes('\\')) {
        errors.push(`${rel}: backslash path not allowed in "${target}"`);
        continue;
      }
      const hashIdx = target.indexOf('#');
      const pathPart = (hashIdx === -1 ? target : target.slice(0, hashIdx)).split('?')[0];
      const fragPart = hashIdx === -1 ? '' : target.slice(hashIdx + 1);

      let targetAbs = abs;
      if (pathPart) {
        let decoded;
        try {
          decoded = decodeURIComponent(pathPart);
        } catch {
          errors.push(`${rel}: invalid URL encoding in "${target}"`);
          continue;
        }
        targetAbs = resolve(dirname(abs), decoded);
        if (!existsSync(targetAbs)) {
          errors.push(`${rel}: broken relative link "${target}"`);
          continue;
        }
      }

      if (fragPart && targetAbs.endsWith('.md')) {
        let decodedFrag;
        try {
          decodedFrag = decodeURIComponent(fragPart).toLowerCase();
        } catch {
          decodedFrag = fragPart.toLowerCase();
        }
        const anchors = getAnchors(targetAbs);
        if (!anchors.has(decodedFrag)) {
          errors.push(`${rel}: broken anchor "#${fragPart}" in ${relative(root, targetAbs).replaceAll('\\', '/')}`);
        }
      }
    }
  }
  return errors;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const errors = runDocChecks();
  if (errors.length > 0) {
    console.error('check-docs failed:');
    for (const err of errors) console.error(`  - ${err}`);
    process.exit(1);
  }
  console.log(`check-docs passed (${ENTRY_DOCS.length} entry docs verified).`);
}
