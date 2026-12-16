import fs from 'node:fs';
import path from 'node:path';

export interface PiRpcArgSpec {
  sessionFile: string;
  provider?: string;
  model?: string;
  thinking?: string;
  extensions?: readonly string[];
  /** A file whose contents Pi appends to the system prompt. */
  appendSystemPrompt?: string;
  /** When set, exactly these skills load (discovered and configured skills are off). */
  skills?: readonly string[];
  /** When set, the tool allowlist; an empty list means no tools. */
  tools?: readonly string[];
}

export interface InvocationRuntime {
  currentScript?: string;
  execPath: string;
  exists: (path: string) => boolean;
}

export function buildPiRpcArgs(spec: PiRpcArgSpec): string[] {
  const args = ['--mode', 'rpc', '--session', spec.sessionFile];
  if (spec.provider) args.push('--provider', spec.provider);
  if (spec.model) args.push('--model', spec.model);
  if (spec.thinking) args.push('--thinking', spec.thinking);
  for (const extension of spec.extensions ?? []) args.push('-e', extension);
  if (spec.appendSystemPrompt) args.push('--append-system-prompt', spec.appendSystemPrompt);
  if (spec.skills) {
    args.push('--no-skills');
    for (const skill of spec.skills) args.push('--skill', skill);
  }
  if (spec.tools) {
    if (spec.tools.length) args.push('--tools', spec.tools.join(','));
    else args.push('--no-tools');
  }
  return args;
}

export function resolvePiInvocation(
  args: string[],
  runtime: InvocationRuntime = {
    currentScript: process.argv[1],
    execPath: process.execPath,
    exists: fs.existsSync,
  },
): { command: string; args: string[] } {
  const currentScript = runtime.currentScript;
  const bunVirtual = currentScript?.startsWith('/$bunfs/root/');
  if (currentScript && !bunVirtual && runtime.exists(currentScript)) {
    return { command: runtime.execPath, args: [currentScript, ...args] };
  }

  const executable = path.basename(runtime.execPath).toLowerCase();
  const genericRuntime = /^(node|bun)(\.exe)?$/.test(executable);
  if (!genericRuntime) return { command: runtime.execPath, args };
  return { command: 'pi', args };
}
