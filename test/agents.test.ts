import { afterEach, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadAgentCatalog } from '../src/agents.ts';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((r) => rm(r, { recursive: true, force: true }))); });

async function catalogOf(files: Record<string, string>) {
  const root = await mkdtemp(join(tmpdir(), 'pi-agents-'));
  roots.push(root);
  await mkdir(join(root, 'agents'));
  for (const [name, text] of Object.entries(files)) await writeFile(join(root, 'agents', name), text);
  return loadAgentCatalog({ agentDir: root, cwd: join(root, 'no-project'), projectTrusted: true });
}

it('requires a non-blank description, because the description is how the parent picks a role', async () => {
  const catalog = await catalogOf({
    'blank.md': '---\ndescription: "  "\n---\nx',
    'missing.md': '---\nmodel: m\n---\nx',
    'plain.md': 'no frontmatter at all',
    'one.md': '---\ndescription: d\n---\nx',
  });
  assert.deepEqual([...catalog.agents.keys()], ['one']);
  assert.deepEqual([...catalog.invalid.keys()].sort(), ['blank', 'missing', 'plain']);
  assert.match(catalog.invalid.get('missing')!, /description is required/);
});

it('takes the name from frontmatter over the file name, keeps the first file of a folder that defines a name, and warns about unused fields', async () => {
  const catalog = await catalogOf({
    'a.md': '---\nname: lead\ndescription: first\ncolor: blue\n---\n',
    'b.md': '---\nname: lead\ndescription: second\n---\n',
  });
  assert.deepEqual([...catalog.agents.keys()], ['lead']);
  assert.equal(catalog.agents.get('lead')!.description, 'first');
  assert.ok(catalog.warnings.some((w) => /b\.md is ignored: another file .* already defines "lead"/.test(w)));
  assert.ok(catalog.warnings.some((w) => /a\.md: field "color" is not used/.test(w)));
});
