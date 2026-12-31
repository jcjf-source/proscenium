import { useEffect, useState } from 'react';
import type { Attachment, TestDetail } from '../../shared/types.ts';
import { duration, outcomeLabel, size, useApi, when } from './api.ts';
import { ApiCalls } from './ApiBits.tsx';
import { FigureNotes, TestRules } from './RuleBits.tsx';
import { Rerun } from './Rerun.tsx';
import { RepoPanel } from './RepoPanel.tsx';
import { Ansi, Headline, Mark, Problem, splitError } from './bits.tsx';

const url = (a: Attachment) => `/attachments/${a.id}/${encodeURIComponent(a.name)}${a.name === 'trace' ? '.zip' : ''}`;
const traceUrl = (a: Attachment) => `/trace-viewer/index.html?trace=${encodeURIComponent(new URL(url(a), location.origin).href)}`;

function TextAttachment({ file }: { file: Attachment }) {
  const [text, setText] = useState<string | null>(null);
  return <details onToggle={e => { if (e.currentTarget.open && text === null) fetch(url(file)).then(r => r.text()).then(setText, () => setText('This attachment couldn’t be loaded.')); }}><summary>{file.name}<small>{size(file.size)}</small></summary><pre>{text ?? 'Loading…'}</pre></details>;
}

export function TestPage({ id }: { id: string }) {
  const { data, error, reload } = useApi<TestDetail>(`/api/tests/${id}`);
  const [chosen, setChosen] = useState(0);
  useEffect(() => setChosen(0), [id]);
  if (error) return <main className="page"><Problem message={error} retry={reload} /></main>;
  if (!data) return <main className="page" aria-busy="true" />;
  const { test, run, attempts, history } = data;
  const attempt = attempts[Math.min(chosen, attempts.length - 1)];
  const files = attempt?.attachments ?? [];
  const usable = files.filter(f => !f.missing);
  const trace = usable.find(f => f.name === 'trace');
  const images = usable.filter(f => f.contentType.startsWith('image/'));
  const videos = usable.filter(f => f.contentType.startsWith('video/'));
  const texts = usable.filter(f => /^text\/|json/.test(f.contentType));
  const others = usable.filter(f => f !== trace && !images.includes(f) && !videos.includes(f) && !texts.includes(f));

  return (
    <main className="page test">
      <nav aria-label="Breadcrumb"><a href="#/runs">Runs</a><span>/</span>{run.rerunOf !== null ? <><a href={`#/tests/${run.rerunOf}`}>The test this reruns</a><span>/</span><span>Rerun on {run.name}, {when(run.startedAt)}</span></> : <a href={`#/runs/${run.id}`}>{run.name}</a>}</nav>
      <header className="test-head">
        <h1>{test.title}</h1>
        <p><span className="result"><Mark outcome={test.outcome} />{outcomeLabel[test.outcome]}</span>{test.path.length > 0 && <span>{test.path.join(' › ')}</span>}<code>{test.file}:{test.line}</code>{test.project && <span>{test.project}</span>}</p>
      </header>

      {history.length > 1 && <section className="past"><h2>Past results</h2><ol>{history.map(h => <li key={h.runId}><a href={`#/tests/${h.testId}`} aria-current={h.testId === test.id ? 'page' : undefined} aria-label={`${h.runName}: ${outcomeLabel[h.outcome]}`} title={`${h.runName}, ${when(h.startedAt)}: ${outcomeLabel[h.outcome]}`}><Mark outcome={h.outcome} size={20} /><small>{h.runName}</small></a></li>)}</ol></section>}

      {run.rerunOf !== null && run.warnings.map(w => <p key={w} className="note">{w}</p>)}
      {(test.outcome === 'failed' || test.outcome === 'flaky') && <Rerun key={test.id} testId={test.id} />}

      {attempts.length > 1 && <div className="attempts" role="group" aria-label="Attempts">{attempts.map((a, i) => <button key={i} aria-pressed={a === attempt} onClick={() => setChosen(i)}><Mark outcome={a.status === 'passed' ? 'passed' : a.status === 'skipped' ? 'skipped' : 'failed'} />{i === 0 ? 'First attempt' : `Retry ${i}`}<small>{a.status === 'timedOut' ? 'timed out' : a.status}, {duration(a.durationMs)}</small></button>)}</div>}

      <FigureNotes notes={data.rules.notes} />

      {attempt && <div className={`evidence ${images.length || videos.length || trace ? '' : 'single'}`}>
        <div>
          {attempt.errors.length === 0 && <p className="note">{attempt.status === 'passed' ? 'This attempt passed.' : attempt.status === 'skipped' ? 'This test was skipped.' : 'This attempt has no error message.'}</p>}
          {attempt.errors.map((e, i) => {
            const { summary, frame, stack } = splitError(e.message);
            const code = e.snippet ?? frame;
            return <section key={i} className="error-block">
              {i === 0 && data.headline && <h2><Headline text={data.headline} /></h2>}
              <pre><Ansi text={summary} /></pre>
              {code && <pre className="code"><Ansi text={code} /></pre>}
              {stack && <details><summary>Stack trace</summary><pre>{stack}</pre></details>}
            </section>;
          })}
          {attempt.stdout && <details><summary>Console output</summary><pre><Ansi text={attempt.stdout} /></pre></details>}
          {attempt.stderr && <details><summary>Error output</summary><pre><Ansi text={attempt.stderr} /></pre></details>}
          {texts.map(f => <TextAttachment key={f.id} file={f} />)}
        </div>
        <aside>
          {trace && <a className="button large" href={traceUrl(trace)} target="_blank" rel="noreferrer">Open trace<small>{size(trace.size)}</small></a>}
          {images.map(f => <figure key={f.id}><a href={url(f)} target="_blank" rel="noreferrer"><img src={url(f)} alt={`${f.name} from this attempt`} /></a><figcaption>{f.name}</figcaption></figure>)}
          {videos.map(f => <figure key={f.id}><video src={url(f)} controls muted /><figcaption>{f.name}</figcaption></figure>)}
          {others.length > 0 && <ul className="others">{others.map(f => <li key={f.id}><a href={url(f)} download>{f.name}</a> <small>{size(f.size)}</small></li>)}</ul>}
        </aside>
      </div>}
      {attempt && <ApiCalls testId={test.id} retry={attempt.retry} />}
      <TestRules rules={data.rules} />
      <RepoPanel testId={test.id} failing={test.outcome === 'failed' || test.outcome === 'flaky'} />
      {files.some(f => f.missing) && <p className="faint">Not included in the import: {files.filter(f => f.missing).map(f => f.name).join(', ')}</p>}
    </main>
  );
}
