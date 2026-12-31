import { spawn, type ChildProcess } from 'node:child_process';
import { join, sep } from 'node:path';
import { setImmediate as breathe } from 'node:timers/promises';
import { filesIn, repoTop } from './environments.ts';
import { Follower, toAddress, type FollowOptions } from './follow.ts';
import { clean, privateValues, RerunError, stopTree, type Place, type Project, type Reruns } from './reruns.ts';
import type { Address, AddressBook, AddressPart, TestAddresses } from '../shared/types.ts';

/** What a Playwright config worked out for one environment. */
interface Answer { projects: { name: string; baseURL: string | null }[]; vars: Record<string, string>; hidden: string[]; problem: string | null }
const KEEP = 2 * 60_000, WAIT = 60_000, AT_ONCE = 3, MOST_FILES = 400, SCAN = 20_000;
const reporter = join(import.meta.dirname, 'ask-reporter.mjs');

/** Works out the addresses tests use: Playwright gives the finished ones, and the code shows how they're made. */
export class Addresses {
  private readonly reruns: Reruns;
  private answers = new Map<string, { at: number; environment: string; answer: Promise<Answer>; done: Answer | null }>();
  private running = new Set<ChildProcess>();
  private queue: (() => void)[] = [];
  private active = 0;
  constructor(reruns: Reruns) {
    this.reruns = reruns;
    reruns.closing.push(() => { for (const child of this.running) stopTree(child); });
    reruns.recognise = (hosts, places) => this.recognise(hosts, places);
  }

  /** Loads the config with an environment's variables. Only used where reruns are allowed, as it runs the project's own code. */
  private ask(place: Place, fresh = false): Promise<Answer> {
    const key = JSON.stringify([place.project.config, Object.entries(place.set).sort()]), kept = this.answers.get(key);
    if (kept && !fresh && Date.now() - kept.at < KEEP) return kept.answer;
    const entry = { at: Date.now(), environment: place.environment, answer: this.load(place), done: null as Answer | null };
    entry.answer.then(a => { entry.done = a; if (a.problem) entry.at = Date.now() - KEEP + 30_000; }, () => this.answers.delete(key));
    if (this.answers.size > 100) this.answers.clear();
    this.answers.set(key, entry);
    return entry.answer;
  }

  private async load({ project, set, environment }: Place): Promise<Answer> {
    if (this.active >= AT_ONCE) await new Promise<void>(go => this.queue.push(go));
    this.active++;
    const { base, always = {}, folder } = this.reruns.config;
    const env = { ...base, ...always, ...set, FORCE_COLOR: '0' };
    try {
      const said: string[] = [];
      const answer = await new Promise<Partial<Answer> | null>((done, fail) => {
        // The filter matches no file, so Playwright loads the config and nothing else.
        const child = spawn(process.execPath, [project.cli, 'test', 'proscenium-only-reads-the-config', '--list', `--config=${project.config}`, `--reporter=${reporter}`], { cwd: project.folder, env, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
        this.running.add(child);
        const timer = setTimeout(() => { said.push('It took more than a minute, so it was stopped.'); stopTree(child); }, WAIT);
        let got: Partial<Answer> | null = null;
        child.on('message', m => { got = m as Partial<Answer>; });
        for (const s of [child.stdout!, child.stderr!]) s.setEncoding('utf8').on('data', (t: string) => { if (said.length < 200) said.push(t); });
        child.on('error', fail);
        child.on('close', () => { clearTimeout(timer); this.running.delete(child); done(got); });
      });
      if (answer && Array.isArray(answer.projects)) {
        const vars = Object.fromEntries(Object.entries(answer.vars ?? {}).filter(([k, v]) => typeof v === 'string' && base[k] !== v));
        return { projects: answer.projects, vars, hidden: answer.hidden ?? [], problem: null };
      }
      const secrets = [...Object.values(always), ...Object.values(set)].filter(v => v.length >= 6).concat(await privateValues(folder!, environment));
      const reason = said.join('').split(/\r?\n/).map(l => clean(l, secrets)).filter(l => l.trim())[0];
      return { projects: [], vars: {}, hidden: [], problem: `Your Playwright config couldn’t be loaded for ${environment}${reason ? `: ${reason}` : '.'}` };
    } finally { this.active--; this.queue.shift()?.(); }
  }

  /** Which environment some addresses belong to, going by what's already been worked out. Starts working out the rest. */
  private recognise(hosts: string[], places: Place[]): { name: string | null; looking: boolean } {
    if (!hosts.length || !places.length || places.length > 12) return { name: null, looking: false };
    for (const p of places) this.ask(p).catch(() => {});
    const mine = [...this.answers.values()].filter(e => places.some(p => p.environment === e.environment));
    const fits = new Set(mine.filter(e => e.done?.projects.some(p => p.baseURL && hosts.includes(URL.parse(p.baseURL)?.host ?? ''))).map(e => e.environment));
    // Another could still turn out to have the same address.
    const looking = mine.some(e => !e.done);
    return { name: fits.size === 1 && !looking ? [...fits][0] : null, looking };
  }

  private async follower(project: Project, set: Record<string, string>, answer: Answer | null): Promise<Follower> {
    const options: FollowOptions = {
      root: await repoTop(this.reruns.config.folder!), folder: project.folder, config: project.config, complete: !!answer && !answer.problem,
      vars: { ...this.reruns.config.always, ...set, ...answer?.vars }, hidden: answer?.hidden ?? [],
    };
    return new Follower(options);
  }

  /** The project's address: Playwright's answer, shown in pieces when the code agrees with it. */
  private base(follower: Follower, name: string, answer: Answer | null): { parts: AddressPart[]; address: Address } | null {
    const read = follower.project(name), more = { kind: 'base' as const, method: null, file: null, line: null, via: [], sometimes: false };
    const make = (parts: AddressPart[]) => ({ parts, address: toAddress(parts, more) });
    if (!answer || answer.problem) return read && make(read);
    const real = (answer.projects.find(p => p.name === name) ?? (answer.projects.length === 1 ? answer.projects[0] : null))?.baseURL;
    if (!real) return null;
    return make(read?.every(p => p.kind !== 'unknown' && p.kind !== 'hidden') && read.map(p => p.text).join('') === real ? read : [{ text: real, kind: 'config', name: null, file: null, line: null }]);
  }

  async forTest(id: number, environmentId: string | null, fresh = false): Promise<TestAddresses | null> {
    const none = { environment: null, asked: false, base: null, opens: [], notes: [], used: [], verdict: null };
    let where: Awaited<ReturnType<Reruns['place']>>;
    try { where = await this.reruns.place(id, environmentId); } catch (e) { if (e instanceof RerunError) return { ...none, problem: e.message }; throw e; }
    if (!where) return null;
    const { place, test, allowed, failedAt, failedHere } = where;
    const answer = allowed ? await this.ask(place, fresh) : null;
    const follower = await this.follower(place.project, place.set, answer);
    const base = this.base(follower, place.testProject, answer), notes = answer?.problem ? [answer.problem] : [];

    const name = test.file.replaceAll('\\', '/').replace(/^(?:\.{0,2}\/)+/, ''), last = name.split('/').pop()!;
    const copies = (await filesIn(place.project.folder, 10, f => f === last)).filter(f => `/${f.split(sep).join('/')}`.endsWith(`/${name}`)).sort((a, b) => a.length - b.length);
    const found = copies.length ? follower.testsIn(copies[0]) : [];
    const near = (list: typeof found) => list.sort((a, b) => Math.abs(a.line - test.line) - Math.abs(b.line - test.line))[0];
    const own = near(found.filter(t => t.title === test.title && t.path.join('\n') === test.path.join('\n'))) ?? near(found.filter(t => t.title === test.title)) ?? found.find(t => t.line === test.line);
    if (!own) notes.push(copies.length ? `This test wasn’t found in your copy of ${name}. It may have been renamed, or be made in a way Proscenium can’t follow.` : `${name} isn’t in your copy of the tests.`);
    const opens = own ? follower.opens(own, base?.parts ?? null) : [];
    const expected = [base?.address, ...opens].filter(a => !!a);
    const hosts = expected.map(a => a.host), sure = !!answer && !answer.problem && !!own && hosts.length > 0 && !hosts.includes(null) && !opens.some(o => o.sometimes);
    const verdict = !failedHere || !failedAt.length || !sure ? null : failedAt.every(h => hosts.includes(h)) ? 'same' : failedAt.some(h => hosts.includes(h)) ? null : 'different';
    return { problem: null, environment: place.environment || null, asked: !!answer && !answer.problem, base: base?.address ?? null, opens, notes: [...notes, ...follower.notes], used: failedAt, verdict };
  }

  /** Every environment, with the addresses its tests use. */
  async book(fresh = false): Promise<AddressBook> {
    const { folder } = this.reruns.config;
    const empty: AddressBook = { folder, setup: null, environments: [], waiting: [], tests: 0 };
    let all: Awaited<ReturnType<Reruns['places']>>;
    try { all = await this.reruns.places(); } catch (e) { if (e instanceof RerunError) return { ...empty, setup: e.message }; throw e; }
    const places = all.places.slice(0, 24), answers = await Promise.all(places.map(p => this.ask(p, fresh)));
    const files = places.length ? (await filesIn(places[0].project.folder, 10, f => /\.(?:spec|test|setup|e2e)\.[cm]?[jt]sx?$/.test(f))).slice(0, MOST_FILES) : [];
    const until = Date.now() + SCAN;
    let tests = 0;
    const seen = new Map<string, AddressBook['environments'][number] & { variants: number }>();
    for (const [i, place] of places.entries()) {
      const answer = answers[i], follower = await this.follower(place.project, place.set, answer);
      const names = answer.projects.length ? answer.projects.map(p => p.name) : [''];
      const projects = names.map(name => ({ name, base: this.base(follower, name, answer)?.address ?? null }));
      const others = new Map<string, { address: Address; tests: number }>(), notes = new Set<string>();
      if (!answer.problem) {
        const main = this.base(follower, names[0], answer), usual = projects.map(p => p.base?.host);
        const share = Date.now() + (until - Date.now()) / (places.length - i);
        let count = 0;
        const late = () => { if (Date.now() <= share) return false; notes.add(`There are a lot of tests, so only ${count.toLocaleString('en')} of them were read.`); return true; };
        reading: for (const file of files) for (const t of [null, ...follower.testsIn(file)]) {
          if (late()) break reading;
          // Lets the rest of the app carry on in between.
          await breathe();
          if (!t) continue;
          count++;
          const here = new Map(follower.opens(t, main?.parts ?? null).filter(a => a.host && !usual.includes(a.host)).map(a => [a.host!, a]));
          for (const [host, address] of here) { const known = others.get(host) ?? { address, tests: 0 }; known.tests++; others.set(host, known); }
        }
        tests = Math.max(tests, count);
      }
      const it = { name: place.environment, variant: place.variant, problem: answer.problem, projects, others: [...others.values()].sort((a, b) => b.tests - a.tests), notes: [...notes, ...follower.notes], variants: 1 };
      // Different kinds of user often share the same addresses.
      const key = JSON.stringify([it.name, it.problem, projects.map(p => p.base?.text), it.others.map(o => o.address.host)]), same = seen.get(key);
      if (same) { same.variants++; same.variant = null; for (const p of projects) if (!same.projects.some(x => x.name === p.name)) same.projects.push(p); } else seen.set(key, it);
    }
    return { ...empty, environments: [...seen.values()].map(({ variants: _, ...e }) => e), waiting: all.waiting, tests };
  }
}
