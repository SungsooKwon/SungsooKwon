// Validates every card SVG. With --png, also saves a static PNG of each card to .preview-png/.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = path.join(ROOT, 'profile/cards');
const png = process.argv.includes('--png');
if (png) await fs.mkdir(path.join(ROOT, '.preview-png'), { recursive: true });

// Minimal XML well-formedness check: balanced tags, quoted attributes, no stray '<' or '&'.
function wellFormed(xml) {
  const stack = [];
  const re = /<(\/?)([a-zA-Z][\w:-]*)((?:\s+[\w:-]+="[^"<]*")*)\s*(\/?)>|<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|([^<]+)|(<)/g;
  let m;
  while ((m = re.exec(xml))) {
    if (m[6]) return `stray '<' at ${m.index}`;
    if (m[5] !== undefined) {
      if (/&(?!(amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);)/i.test(m[5])) return `bad entity near ${m.index}`;
      continue;
    }
    if (!m[2]) continue;
    if (m[1]) { if (stack.pop() !== m[2]) return `mismatched </${m[2]}> at ${m.index}`; }
    else if (!m[4]) stack.push(m[2]);
  }
  return stack.length ? `unclosed <${stack.pop()}>` : null;
}

let bad = 0;
const files = (await fs.readdir(dir)).filter((f) => f.endsWith('.svg')).sort();
for (const f of files) {
  const svg = await fs.readFile(path.join(dir, f), 'utf8');
  const problems = [];
  const wf = wellFormed(svg.trim());
  if (wf) problems.push(wf);
  if (/<script|on\w+="/i.test(svg)) problems.push('contains script');
  if (/(href|src)="(https?:)?\/\//i.test(svg) || /url\((?!data:|#)/.test(svg)) problems.push('references an outside file');
  if (!svg.includes('prefers-reduced-motion')) problems.push('no reduced-motion rule');
  try {
    const img = sharp(Buffer.from(svg));
    const meta = await img.metadata();
    if (png) await img.png().toFile(path.join(ROOT, '.preview-png', f.replace('.svg', '.png')));
    if (!meta.width) problems.push('no size');
  } catch (e) {
    problems.push('render failed: ' + e.message);
  }
  if (problems.length) bad++;
  console.log(`${problems.length ? 'FAIL' : 'ok  '} ${f.padEnd(26)} ${(svg.length / 1024).toFixed(0).padStart(4)} KB ${problems.join('; ')}`);
}
console.log(`\n${files.length - bad}/${files.length} cards valid`);
process.exit(bad ? 1 : 0);
