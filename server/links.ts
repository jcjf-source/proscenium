/** Splits a setting that may be separated by commas, spaces or new lines. */
export const splitList = (value: string | null | undefined) => (value ?? '').split(/[\s,]+/).map(s => s.trim()).filter(Boolean);

export interface AdoLink {
  url: string;
  /** Everything before the project, e.g. https://dev.azure.com/my-org */
  base: string;
  project: string;
  target: { kind: 'project' } | { kind: 'pipeline'; id: number } | { kind: 'build'; id: number } | { kind: 'repo'; name: string } | { kind: 'pull'; id: number };
}

export class LinkError extends Error {}

const local = (host: string) => host === 'localhost' || host === '127.0.0.1';
const enc = encodeURIComponent;
const dec = (s: string) => { try { return decodeURIComponent(s); } catch { return s; } };
export const isCloudAdo = (host: string) => host === 'dev.azure.com' || host.endsWith('.dev.azure.com') || host.endsWith('.visualstudio.com');

function toUrl(text: string): URL {
  const ssh = text.match(/^(?:ssh:\/\/)?git@ssh\.dev\.azure\.com[:/]v3\/([^/]+)\/([^/]+)\/([^/]+?)\/?$/);
  if (ssh) return new URL(`https://dev.azure.com/${ssh[1]}/${ssh[2]}/_git/${ssh[3]}`);
  // "my-org/my-project" on its own is common shorthand.
  const short = /^[\w.-]+\/[\w.%-]+$/.test(text) && !text.includes('://') && !/\.(com|net|org|io)\//.test(text);
  const full = short ? `https://dev.azure.com/${text}` : /^[a-z]+:\/\//i.test(text) ? text : `https://${text}`;
  let url: URL;
  try { url = new URL(full); } catch { throw new LinkError(`"${text}" isn’t a link. Use %20 for spaces in names.`); }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local(url.hostname))) throw new LinkError(`"${text}" must start with https://`);
  return url;
}

/** Reads any Azure DevOps link someone might copy from the browser. */
export function parseAdoLink(text: string): AdoLink {
  const url = toUrl(text.trim());
  // Clone links look like https://org@dev.azure.com/... and the user part isn't needed.
  const segments = url.pathname.split('/').filter(Boolean).map(dec);
  const marker = segments.findIndex(s => s.startsWith('_'));
  const before = marker === -1 ? segments : segments.slice(0, marker);
  const after = marker === -1 ? [] : segments.slice(marker);
  const needed = url.hostname.endsWith('.visualstudio.com') ? 1 : 2;
  // A repo with the same name as its project is shortened to /org/_git/name.
  if (after[0] === '_git' && after[1] && before.length === needed - 1) before.push(after[1]);
  if (before.length < needed) throw new LinkError(`"${text}" doesn’t include a project. Open the project in Azure DevOps and copy the link from there.`);
  const project = before.pop()!;
  const base = url.origin + before.map(s => `/${enc(s)}`).join('');

  const number = (name: string) => { const v = [...url.searchParams].find(([k]) => k.toLowerCase() === name)?.[1]; return v && /^\d+$/.test(v) ? Number(v) : null; };
  const build = number('buildid');
  const pipeline = number('definitionid') ?? number('pipelineid');
  const pull = after.findIndex(s => s.toLowerCase() === 'pullrequest');
  let target: AdoLink['target'] = { kind: 'project' };
  if (build) target = { kind: 'build', id: build };
  else if (pipeline) target = { kind: 'pipeline', id: pipeline };
  else if (pull > 0 && /^\d+$/.test(after[pull + 1] ?? '')) target = { kind: 'pull', id: Number(after[pull + 1]) };
  else if (after[0] === '_git' && after[1]) target = { kind: 'repo', name: after[1] };
  return { url: `${url.origin}${url.pathname}${url.search}`, base, project, target };
}

export type RepoTarget =
  | { kind: 'local'; path: string }
  | { kind: 'remote'; clone: string; web: string; host: 'ado' | 'github' | 'other' };

/** Accepts an Azure DevOps, GitHub or other git link, or a folder on this machine. */
export function parseRepo(text: string): RepoTarget {
  const value = text.trim().replace(/^["']|["']$/g, '');
  if (/^[a-z]:[\\/]/i.test(value) || /^(\/|\.{1,2}[\\/]|~[\\/]|\\\\)/.test(value)) return { kind: 'local', path: value };
  const scp = value.match(/^git@([\w.-]+):(.+?)(?:\.git)?\/?$/);
  if (scp && scp[1] !== 'ssh.dev.azure.com') {
    return { kind: 'remote', clone: value, web: `https://${scp[1]}/${scp[2]}`, host: scp[1] === 'github.com' ? 'github' : 'other' };
  }
  const github = value.match(/^[\w-]+\/[\w.-]+$/) ? new URL(`https://github.com/${value}`) : null;
  const url = github ?? toUrl(value);
  if (url.password) throw new LinkError('Take the password or token out of TEST_REPO. Use ADO_PAT, or sign in with git.');
  if (url.hostname === 'github.com') {
    const [owner, name] = url.pathname.split('/').filter(Boolean);
    if (!owner || !name) throw new LinkError(`"${text}" doesn’t include a repository.`);
    const web = `https://github.com/${owner}/${name.replace(/\.git$/, '')}`;
    return { kind: 'remote', clone: `${web}.git`, web, host: 'github' };
  }
  if (isCloudAdo(url.hostname) || url.pathname.includes('/_git/')) {
    const link = parseAdoLink(value);
    const name = url.pathname.split('/_git/')[1]?.split('/')[0];
    if (!name) throw new LinkError(`"${text}" is a project, not a repository. Open Repos and copy the link from there.`);
    const web = `${link.base}/${enc(link.project)}/_git/${enc(dec(name))}`;
    return { kind: 'remote', clone: web, web, host: 'ado' };
  }
  const web = `${url.origin}${url.pathname.replace(/(\.git)?\/?$/, '')}`;
  return { kind: 'remote', clone: `${url.origin}${url.pathname}`, web, host: 'other' };
}

export const fileUrl = (repo: { web: string; host: string }, commit: string, path: string, line: number) =>
  repo.host === 'ado' ? `${repo.web}?path=${enc(`/${path}`)}&version=GC${commit}&line=${line}&lineEnd=${line + 1}&lineStartColumn=1&lineEndColumn=1&_a=contents`
    : repo.host === 'github' ? `${repo.web}/blob/${commit}/${path.split('/').map(enc).join('/')}#L${line}` : null;
export const commitUrl = (repo: { web: string; host: string }, commit: string) => (repo.host === 'other' ? null : `${repo.web}/commit/${commit}`);
