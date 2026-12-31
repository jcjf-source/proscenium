import { useState } from 'react';
import type { PipelineStatus } from '../../shared/types.ts';
import { plural, size } from './api.ts';
import { CountsBar, Mark } from './bits.tsx';
import { StatusDot } from './CronPage.tsx';
import type { Downloads } from './Downloads.tsx';
import { buildMark, importable, progressOf, standing } from './pipelines.ts';

/** Recent builds, oldest on the left. Each opens its results, or the build itself when they haven't been imported. */
function Builds({ pipeline }: { pipeline: PipelineStatus }) {
  if (!pipeline.builds.length) return null;
  return <ol className="build-strip" aria-label="Recent builds, oldest first">{pipeline.builds.slice(0, 10).reverse().map(b => {
    const { outcome, text } = buildMark(b, pipeline.passMark);
    const label = `${b.number}: ${text}${b.run ? '' : '. Results not imported'}`;
    return <li key={b.id}><a href={b.run ? `#/runs/${b.run.id}` : b.url} {...(b.run ? {} : { target: '_blank', rel: 'noreferrer' })} aria-label={label} title={label} className={b.run ? undefined : 'outside'}><Mark outcome={outcome} size={16} /></a></li>;
  })}</ol>;
}

export function PipelineRows({ pipelines, downloads }: { pipelines: PipelineStatus[]; downloads: Downloads }) {
  const [problem, setProblem] = useState<string | null>(null);
  const start = async (id: string, build: number) => { setProblem(null); try { await downloads.start(id, [build]); } catch (e) { setProblem((e as Error).message); } };
  return <>
    {problem && <p className="error" role="alert">{problem}</p>}
    <ul className="pipeline-rows">{pipelines.map(p => {
      const s = standing(p);
      const latest = importable(p);
      const progress = latest && progressOf(downloads, p.id, latest.id);
      return <li key={p.id}>
        <StatusDot status={s.icon} />
        <div className="who"><a href={`#/pipelines/${p.id}`}>{p.name}</a>{p.newCount > 0 && <span className="badge">{p.newCount} new</span>}<small>{s.detail}</small></div>
        <Builds pipeline={p} />
        <div className="how"><b>{s.text}</b>{s.counts && <CountsBar counts={s.counts} />}</div>
        <div className="do">{progress ? <span role="status">{progress}</span> : latest ? <button className="button quiet" onClick={() => void start(p.id, latest.id)} aria-label={`Import the latest results of ${p.name}`} title={`Import ${latest.number}`}>Import{latest.size !== null && <small>{size(latest.size)}</small>}</button> : s.runId ? <a href={`#/runs/${s.runId}`}>Results<span className="sr"> of {p.name}</span></a> : p.lastRun ? <a href={`#/runs/${p.lastRun.id}`}>Last results<span className="sr"> of {p.name}</span></a> : null}</div>
      </li>;
    })}</ul>
  </>;
}

/** Brings in the newest results of every pipeline that has some waiting. */
export function ImportLatest({ pipelines, downloads }: { pipelines: PipelineStatus[]; downloads: Downloads }) {
  const [problem, setProblem] = useState<string | null>(null);
  const waiting = pipelines.flatMap(p => { const b = importable(p); return b && !progressOf(downloads, p.id, b.id) ? [{ id: p.id, build: b }] : []; });
  if (waiting.length < 2) return null;
  const sizes = waiting.map(w => w.build.size);
  const go = async () => { setProblem(null); try { for (const w of waiting) await downloads.start(w.id, [w.build.id]); } catch (e) { setProblem((e as Error).message); } };
  return <>{problem && <p className="error" role="alert">{problem}</p>}<button className="button quiet" onClick={() => void go()}>Import latest from {plural(waiting.length, 'pipeline')}{sizes.every(n => n !== null) && <small>{size(sizes.reduce((a, b) => a + b, 0))}</small>}</button></>;
}
