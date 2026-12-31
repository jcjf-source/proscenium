import type { TestSource } from '../../shared/types.ts';
import { plural, useApi, when } from './api.ts';

type Found = Extract<TestSource, { status: 'ok' }>;

function verdict({ since }: Found) {
  if (!since) return null;
  const { file, total, runName } = since;
  if (file.length) return `This file has changed ${file.length === 1 ? 'once' : `${file.length} times`} since the test last passed, in ${runName}. Start there.`;
  if (total) return `This file hasn’t changed since the test last passed, in ${runName}, but ${plural(total, 'other commit')} went into the repo.`;
  return `Nothing in the test repo has changed since this last passed, in ${runName}. Look at the app or its environment.`;
}

/** Shows the test's code from the test repository, and what changed around it. */
export function RepoPanel({ testId, failing }: { testId: number; failing: boolean }) {
  const { data, error } = useApi<TestSource>(`/api/tests/${testId}/source`);
  if (error) return <section className="repo"><h2>In the test repo</h2><p className="faint">{error}</p></section>;
  if (!data) return <section className="repo" aria-busy="true"><h2>In the test repo</h2><p className="faint" role="status">Looking in the repository…</p></section>;
  if (data.status === 'off') return null;
  if (data.status !== 'ok') return <section className="repo"><h2>In the test repo</h2><p className="faint">{data.message}</p></section>;
  const fresh = new Set(data.since?.file.map(c => c.sha));
  const text = failing ? verdict(data) : null;
  return (
    <section className="repo">
      <header><h2>In the test repo</h2>{data.url ? <a href={data.url} target="_blank" rel="noreferrer"><code>{data.path}:{data.line}</code></a> : <code>{data.path}:{data.line}</code>}</header>
      {text && <p className="verdict">{text}{data.since && !data.since.exact && <span className="faint"> Compared by date, as the runs don’t record a commit from this repo.</span>}</p>}
      <div className="columns">
        <pre>{data.code.map((l, i) => <span key={i}><i>{data.line + i}</i>{l}</span>)}</pre>
        <div>
          <ul className="commits">{data.commits.map(c => <li key={c.sha} className={fresh.has(c.sha) ? 'fresh' : ''}>{c.url ? <a href={c.url} target="_blank" rel="noreferrer">{c.subject}</a> : c.subject}<small>{c.author}, {when(c.date)}{fresh.has(c.sha) && ' · Since it last passed'}</small></li>)}</ul>
          {data.basis === 'latest' && <p className="faint">This is the latest version. The repo has no commits from before this run.</p>}
        </div>
      </div>
    </section>
  );
}
