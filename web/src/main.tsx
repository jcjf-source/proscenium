import '@fontsource-variable/instrument-sans/index.css';
import '@fontsource-variable/jetbrains-mono/index.css';
import './styles.css';
import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { ImportResult } from '../../shared/types.ts';
import { plural } from './api.ts';
import { Logo } from './bits.tsx';
import { ConnectionsPage } from './ConnectionsPage.tsx';
import { CronPage } from './CronPage.tsx';
import { DashboardPage } from './DashboardPage.tsx';
import { DocsPage } from './DocsPage.tsx';
import { DownloadDock, fractionOf, useDownloads } from './Downloads.tsx';
import { EnvironmentsPage } from './EnvironmentsPage.tsx';
import { ImportDialog } from './ImportDialog.tsx';
import { usePipelines } from './pipelines.ts';
import { PipelinesPage } from './PipelinesPage.tsx';
import { RulesPage } from './RulesPage.tsx';
import { RunPage } from './RunPage.tsx';
import { SettingsPage } from './SettingsPage.tsx';
import { RunsPage } from './RunsPage.tsx';
import { SuitePage } from './SuitePage.tsx';
import { TestPage } from './TestPage.tsx';
import { UpdateBanner, UpdateDialog, useUpdates } from './Updates.tsx';

const read = () => location.hash.replace(/^#\/?/, '').split('/');

function App() {
  const [route, setRoute] = useState(read);
  const [theme, setTheme] = useState(document.documentElement.dataset.theme);
  const [files, setFiles] = useState<File[] | null>(null);
  const [pdfs, setPdfs] = useState<File[]>([]);
  const [dragging, setDragging] = useState(false);
  const [version, setVersion] = useState(0);
  const downloads = useDownloads();
  const updates = useUpdates();
  const [updating, setUpdating] = useState(false);
  // Runs arrive in the background, so refresh the pages that list them.
  const arrived = downloads.list.filter(d => d.state === 'done').map(d => d.id).join();
  const pipelines = usePipelines(arrived);
  const fresh = pipelines.data?.newCount ?? 0;
  const current = downloads.list.find(d => d.state === 'downloading');
  const percent = current ? fractionOf(current) : null;
  const title = `${percent === null ? '' : `${Math.floor(percent * 100)}% · `}Proscenium`;
  useEffect(() => { document.title = title; }, [title]);

  useEffect(() => {
    const go = () => { setRoute(read()); scrollTo(0, 0); };
    addEventListener('hashchange', go);
    return () => removeEventListener('hashchange', go);
  }, []);

  useEffect(() => {
    let depth = 0;
    const hasFiles = (e: DragEvent) => !!e.dataTransfer?.types.includes('Files');
    const enter = (e: DragEvent) => { if (hasFiles(e)) { depth++; setDragging(true); } };
    const leave = (e: DragEvent) => { if (hasFiles(e) && --depth <= 0) { depth = 0; setDragging(false); } };
    const over = (e: DragEvent) => { if (hasFiles(e)) e.preventDefault(); };
    const drop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      setDragging(false);
      const dropped = [...(e.dataTransfer?.files ?? [])];
      const isPdf = (f: File) => /\.pdf$/i.test(f.name) || f.type === 'application/pdf';
      const reports = dropped.filter(f => !isPdf(f));
      if (reports.length) setFiles(f => [...(f ?? []), ...reports]);
      if (reports.length < dropped.length) { setPdfs(dropped.filter(isPdf)); location.hash = '#/docs'; }
    };
    addEventListener('dragenter', enter); addEventListener('dragleave', leave); addEventListener('dragover', over); addEventListener('drop', drop);
    return () => { removeEventListener('dragenter', enter); removeEventListener('dragleave', leave); removeEventListener('dragover', over); removeEventListener('drop', drop); };
  }, []);

  const flip = () => {
    const next = theme === 'light' ? 'dark' : 'light';
    document.documentElement.dataset.theme = next;
    localStorage.setItem('theme', next);
    setTheme(next);
  };
  const done = (result: ImportResult) => {
    setFiles(null);
    setVersion(v => v + 1);
    location.hash = result.runs.length === 1 ? `#/runs/${result.runs[0].id}` : '#/runs';
  };
  const [page, id, extra] = route;

  return (
    <>
      <header className="bar">
        <a className="brand" href="#/"><Logo />Proscenium</a>
        <nav aria-label="Main"><a href="#/" aria-current={page === '' ? 'page' : undefined}>Dashboard</a><a href="#/runs" aria-current={page === 'runs' ? 'page' : undefined}>Runs</a><a href="#/suite" aria-current={page === 'suite' ? 'page' : undefined}>Test suite</a><a href="#/pipelines" aria-current={page === 'pipelines' ? 'page' : undefined}>Pipelines{fresh > 0 && <span className="badge" title={`${plural(fresh, 'new build')} with test reports`}>{fresh}<span className="sr"> new</span></span>}</a><a href="#/cron" aria-current={page === 'cron' ? 'page' : undefined}>Cron jobs</a><a href="#/rules" aria-current={page === 'rules' ? 'page' : undefined}>Rules</a><a href="#/docs" aria-current={page === 'docs' ? 'page' : undefined}>API docs</a><a href="#/connections" aria-current={page === 'connections' || page === 'settings' || page === 'environments' ? 'page' : undefined}>Connections</a></nav>
        <button className="icon" onClick={flip} aria-label={`Switch to ${theme === 'light' ? 'dark' : 'light'} theme`} title={`Switch to ${theme === 'light' ? 'dark' : 'light'} theme`}>
          <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.700" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            {theme === 'light' ? <path d="M16.500 11.800A7 7 0 0 1 8.200 3.500a7 7 0 1 0 8.300 8.300z" /> : <><circle cx="10" cy="10" r="3.400" /><path d="M10 2v1.600M10 16.400V18M2 10h1.600M16.400 10H18M4.350 4.350l1.130 1.130M14.520 14.520l1.130 1.130M4.350 15.650l1.130-1.130M14.520 5.480l1.130-1.130" /></>}
          </svg>
        </button>
      </header>
      <UpdateBanner status={updates.status} onOpen={() => setUpdating(true)} />
      {page === 'runs' && id ? <RunPage key={id + (extra ?? '')} id={id} pattern={extra} /> : page === 'runs' ? <RunsPage key={version} pipelines={pipelines.data?.pipelines ?? []} arrived={arrived} onImport={() => setFiles([])} /> : page === 'tests' && id ? <TestPage id={id} /> : page === 'pipelines' ? <PipelinesPage id={id} pipelines={pipelines} downloads={downloads} /> : page === 'cron' ? <CronPage id={id} /> : page === 'rules' ? <RulesPage area={id} /> : page === 'docs' ? <DocsPage id={id} dropped={pdfs} onTaken={() => setPdfs([])} /> : page === 'settings' ? <SettingsPage /> : page === 'environments' ? <EnvironmentsPage /> : page === 'suite' ? <SuitePage tab={id} /> : page === 'connections' ? <ConnectionsPage updates={updates} onUpdate={() => setUpdating(true)} /> : <DashboardPage key={`home${version}`} pipelines={pipelines} downloads={downloads} arrived={arrived} />}
      {page !== 'pipelines' && <DownloadDock downloads={downloads} />}
      {updating && <UpdateDialog updates={updates} onClose={() => setUpdating(false)} />}
      {files && <ImportDialog files={files} onFiles={setFiles} onClose={() => setFiles(null)} onDone={done} />}
      {dragging && <div className="drop-anywhere" aria-hidden="true"><strong>Drop to import</strong></div>}
    </>
  );
}

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
