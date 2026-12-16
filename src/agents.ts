import { createHash } from 'node:crypto';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { basename, delimiter, dirname, extname, isAbsolute, join, resolve, sep } from 'node:path';
import { parseFrontmatter } from '@earendil-works/pi-coding-agent';
import { parseRole, ROLE_FIELDS, type RoleConfig } from './config.ts';

/**
 * Agent definition files: one Markdown file per role, in the format of Pi's subagent example (and Claude Code's):
 * YAML frontmatter with `description` and optional `name`, `model`, `tools`, `skills` and the other role fields, and a
 * body that is appended to the worker's system prompt. They live in `<agentDir>/agents`, in a trusted project's
 * `.pi/agents`, and in the directories a launcher names in PI_PERSISTENT_SUBAGENTS_AGENTS_DIR. Files are read when a
 * worker starts or resumes, so an edit applies to the next start without reloading Pi.
 */

/** Where a definition came from; for one name, a later source replaces an earlier one. */
export type AgentSource = 'global' | 'project' | 'env';

export interface AgentDefinition {
  name: string;
  description: string;
  /** Absolute path of the file. */
  file: string;
  source: AgentSource;
  /** sha256 of the file's bytes: the revision a worker started from. */
  sha: string;
  /** The body, appended to the worker's system prompt; may be empty. */
  prompt: string;
  /** provider, model, thinking and worker policy, validated as a config role. */
  role: RoleConfig;
  /** Pi tool allowlist (--tools); an empty list starts the worker without tools. */
  tools?: string[];
  /** Absolute skill paths; when present the worker loads exactly these and no discovered skills. */
  skills?: string[];
  /** Frontmatter keys this plugin does not use (for example Claude Code's `color`). */
  ignored: string[];
}

export interface AgentCatalog {
  agents: ReadonlyMap<string, AgentDefinition>;
  /** Files that could not be used and directories that could not be read, one line each. */
  warnings: string[];
  /** For a file that failed to load, its name stem → why, so an unknown role can say what went wrong. */
  invalid: ReadonlyMap<string, string>;
}

/** Absolute directories, separated by the platform path delimiter, that a launcher names for this session. */
export const AGENTS_DIR_ENV = 'PI_PERSISTENT_SUBAGENTS_AGENTS_DIR';

const AGENT_KEYS = new Set(['name', 'description', 'tools', 'skills']);

export interface AgentLocations {
  agentDir: string;
  cwd: string;
  /** Pi's ctx.isProjectTrusted(): a project's .pi/agents counts only in a trusted project. */
  projectTrusted: boolean;
  /** The value of PI_PERSISTENT_SUBAGENTS_AGENTS_DIR. */
  envValue?: string;
}

export async function loadAgentCatalog(locations: AgentLocations): Promise<AgentCatalog> {
  const warnings: string[] = [];
  const agents = new Map<string, AgentDefinition>();
  const invalid = new Map<string, string>();
  const dirs: { dir: string; source: AgentSource }[] = [{ dir: join(locations.agentDir, 'agents'), source: 'global' }];
  const projectDir = join(locations.cwd, '.pi', 'agents');
  if (locations.projectTrusted) dirs.push({ dir: projectDir, source: 'project' });
  else if (await isDirectory(projectDir)) {
    // Same rule as the project config: a cloned repository must not define workers before it is trusted.
    warnings.push(`project agents in ${projectDir} are ignored because Pi does not trust this project (trust it, or start Pi with --approve)`);
  }
  for (const raw of (locations.envValue ?? '').split(delimiter)) {
    const dir = raw.trim();
    if (!dir) continue;
    if (!isAbsolute(dir)) {
      warnings.push(`${AGENTS_DIR_ENV} entry "${dir}" is ignored: it must be an absolute path`);
      continue;
    }
    dirs.push({ dir, source: 'env' });
  }

  for (const { dir, source } of dirs) {
    let files: string[];
    try {
      files = (await readdir(dir)).filter((name) => extname(name) === '.md').sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') warnings.push(`agents directory ${dir} could not be read: ${message(error)}`);
      continue;
    }
    const defined = new Set<string>();
    for (const fileName of files) {
      const file = join(dir, fileName);
      try {
        const definition = await readAgentFile(file, source, dirname(dir));
        if (defined.has(definition.name)) {
          warnings.push(`agent file ${file} is ignored: another file in ${dir} already defines "${definition.name}"`);
          continue;
        }
        defined.add(definition.name);
        agents.set(definition.name, definition);
        for (const key of definition.ignored) warnings.push(`agent file ${file}: field "${key}" is not used and was ignored`);
      } catch (error) {
        warnings.push(`agent file ${file} is invalid and was ignored: ${message(error)}`);
        invalid.set(basename(fileName, '.md'), `${file}: ${message(error)}`);
      }
    }
  }
  return { agents, warnings, invalid };
}

/**
 * One definition file. `root` is the folder that holds its agents folder: skills are named relative to `<root>/skills`
 * or given as paths relative to the file, and must stay inside `root`.
 */
export async function readAgentFile(file: string, source: AgentSource, root: string): Promise<AgentDefinition> {
  const bytes = await readFile(file);
  let parsed: { frontmatter: unknown; body: string };
  try {
    parsed = parseFrontmatter(bytes.toString('utf8'));
  } catch (error) {
    throw new Error(`frontmatter is not valid YAML: ${message(error)}`);
  }
  const fields = parsed.frontmatter;
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw new Error('frontmatter must be a YAML mapping');
  const raw = fields as Record<string, unknown>;
  if (typeof raw.description !== 'string' || !raw.description.trim()) throw new Error('description is required: say when to use this agent');
  const name = 'name' in raw ? requiredName(raw.name) : basename(file, '.md');
  const role = parseRole(Object.fromEntries(Object.entries(raw).filter(([key]) => ROLE_FIELDS.has(key))), '', 'agent file');
  const tools = 'tools' in raw ? nameList(raw.tools, 'tools') : undefined;
  const skills = 'skills' in raw ? await skillPaths(nameList(raw.skills, 'skills'), dirname(file), root) : undefined;
  return {
    name,
    description: role.description!,
    file,
    source,
    sha: sha256(bytes),
    prompt: parsed.body,
    role,
    ...(tools ? { tools } : {}),
    ...(skills ? { skills } : {}),
    ignored: Object.keys(raw).filter((key) => !ROLE_FIELDS.has(key) && !AGENT_KEYS.has(key)),
  };
}

/** The revision of a definition file as it is now, or undefined when it can no longer be read. */
export async function currentSha(file: string): Promise<string | undefined> {
  try {
    return sha256(await readFile(file));
  } catch {
    return undefined;
  }
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function skillPaths(entries: string[], base: string, root: string): Promise<string[]> {
  const realRoot = await realpath(root);
  const paths: string[] = [];
  for (const entry of entries) {
    // A bare name is a skill folder under <root>/skills, as Pi lays out .pi/skills; anything else is a path.
    const target = /[\\/]/.test(entry) || entry.startsWith('.') ? resolve(base, entry) : join(root, 'skills', entry);
    let real: string;
    try {
      real = await realpath(target);
    } catch {
      throw new Error(`skill "${entry}" does not exist (${target})`);
    }
    if (real !== realRoot && !real.startsWith(realRoot + sep)) {
      throw new Error(`skill "${entry}" resolves outside ${root}; an agent file may only use skills inside the folder that holds its agents folder`);
    }
    paths.push(real);
  }
  return paths;
}

function nameList(value: unknown, field: string): string[] {
  const items = typeof value === 'string' ? value.split(',') : Array.isArray(value) && value.every((item) => typeof item === 'string') ? value : undefined;
  if (!items) throw new Error(`${field} must be a list of names, or one comma-separated string`);
  return items.map((item) => item.trim()).filter(Boolean);
}

function requiredName(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('name must be a non-empty string');
  return value.trim();
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
