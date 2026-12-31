import { useState } from 'react';
import type { Figure, FigureNote, Rule, RunDetail, TestRules as Rules } from '../../shared/types.ts';
import { plural } from './api.ts';
import { Mark } from './bits.tsx';

export const longDate = (iso: string) => new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
export const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).format(Date.now());

export function FigureNotes({ notes, wide }: { notes: (FigureNote & { testIds?: number[] })[]; wide?: boolean }) {
  if (!notes.length) return null;
  return <ul className={`figure-notes ${wide ? 'wide' : ''}`}>{notes.map(n => (
    <li key={n.ruleId + n.text}>
      <svg width="22" height="22" viewBox="0 0 22 22" aria-hidden="true"><rect x="3.500" y="4.500" width="15" height="14" rx="3" /><path d="M3.500 9h15M7.500 2.800v3.400M14.500 2.800v3.400" /></svg>
      <div><p><b>{n.title}</b></p><p>{n.text} <a href={`#/rules/${n.areaId}`}>See the rule</a>{wide && n.testIds && <> <a href={`#/tests/${n.testIds[0]}`}>{n.testIds.length > 1 ? `See the first of ${n.testIds.length} tests` : 'See the test'}</a></>}</p></div>
    </li>))}</ul>;
}

/** Which parts of the platform the failures touch, most serious first. */
export function Affects({ data }: { data: RunDetail }) {
  const [all, setAll] = useState(false);
  const [everyNote, setEveryNote] = useState(false);
  const { areas, tests, notes } = data;
  if (!areas.length) return null;
  const byId = new Map(tests.map(t => [t.id, t]));
  const placed = new Set(areas.flatMap(a => a.testIds));
  const other = tests.filter(t => (t.outcome === 'failed' || t.outcome === 'flaky') && !placed.has(t.id)).length;
  return (
    <section className="affects">
      <header><h2>What this affects</h2><a className="link" href="#/rules">How this is worked out</a></header>
      <ul>{(all ? areas : areas.slice(0, 5)).map(a => {
        return <li key={a.id}><details>
          <summary>
            <svg className="chevron" width="14" height="14" viewBox="0 0 14 14" aria-hidden="true"><path d="M5 2.500L9.500 7L5 11.500" /></svg>
            <span><b>{a.name}</b>{a.rules.length > 0 && <small>{a.rules.join(', ')}</small>}</span>
            <span>{[a.failed && `${a.failed} failed`, a.flaky && `${a.flaky} flaky`].filter(Boolean).join(', ')}<small>of {plural(a.total, 'test')}</small></span>
          </summary>
          <div className="inside">
            <p>{a.why} <a href={`#/rules/${a.id}`}>See the rules</a></p>
            <ul className="affected">{a.testIds.map(id => { const t = byId.get(id)!; return <li key={id}><a href={`#/tests/${id}`}><Mark outcome={t.outcome} /><span>{t.title}<small>{t.file}{t.project && `, ${t.project}`}</small></span></a></li>; })}</ul>
          </div>
        </details></li>;
      })}</ul>
      {areas.length > 5 && !all && <button className="link" onClick={() => setAll(true)}>Show all {areas.length} areas</button>}
      {notes.length > 0 && <h3>Figures worth checking</h3>}
      <FigureNotes notes={everyNote ? notes : notes.slice(0, 3)} wide />
      {notes.length > 3 && !everyNote && <button className="link" onClick={() => setEveryNote(true)}>Show all {notes.length} figures</button>}
      {other > 0 && <p className="faint">{other === 1 ? '1 other failing or flaky test doesn’t' : `${other} other failing or flaky tests don’t`} match an area.</p>}
    </section>
  );
}

function FigureRow({ figure, date }: { figure: Figure; date: string }) {
  return <div><dt>{figure.name}</dt><dd>{figure.periods.toReversed().map(p => {
    const past = !!p.to && p.to < date;
    const future = !!p.from && p.from > date;
    const dates = past ? (p.from ? `${longDate(p.from)} to ${longDate(p.to!)}` : `until ${longDate(p.to!)}`) : p.from ? `${future ? 'from' : 'since'} ${longDate(p.from)}` : p.to && figure.periods.length > 1 ? `until ${longDate(p.to)}` : '';
    // The first year a figure is known for isn't always the year it began.
    const first = p === figure.periods[0] && figure.periods.length === 1;
    return <span key={p.text + p.from}>{past || future ? p.text : <b>{p.text}</b>}{dates && !first && <small>{dates}</small>}</span>;
  })}</dd></div>;
}

export function RuleCard({ rule, date }: { rule: Rule; date: string }) {
  return <article className="rule">
    <h4>{rule.title}</h4>
    <p>{rule.text}</p>
    {rule.figures.length > 0 && <dl className="figures">{rule.figures.map(f => <FigureRow key={f.name} figure={f} date={date} />)}</dl>}
    <p className="from">{rule.own && 'Your own rule'}{rule.own && rule.source && '. '}{rule.source && <a href={rule.source.url} target="_blank" rel="noreferrer">{rule.source.name}</a>}{rule.checked && `, checked ${longDate(rule.checked)}`}</p>
  </article>;
}

export function TestRules({ rules }: { rules: Rules }) {
  if (!rules.areas.length) return null;
  return (
    <section className="rules-for">
      <header><h2>Rules that may apply</h2><small>As they stood on {longDate(rules.date)}, the day of this run</small></header>
      {rules.areas.slice(0, 3).map(a => <div key={a.id}>
        <h3><a href={`#/rules/${a.id}`}>{a.name}</a></h3>
        <div className="rule-list">{a.rules.map(r => <RuleCard key={r.id} rule={r} date={rules.date} />)}</div>
      </div>)}
    </section>
  );
}
