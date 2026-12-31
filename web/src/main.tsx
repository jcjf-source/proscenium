import '@fontsource-variable/archivo/wdth.css';
import '@fontsource-variable/jetbrains-mono/index.css';
import './styles.css';
import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { ImportResult } from '../../shared/types.ts';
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
import { ServicesPage } from './ServicesPage.tsx';
import { SettingsPage } from './SettingsPage.tsx';
import { pageName, Search, Shell } from './Shell.tsx';
import { RunsPage } from './RunsPage.tsx';
import { SuitePage } from './SuitePage.tsx';
import { TestPage } from './TestPage.tsx';
import { UpdateBanner, UpdateDialog, useUpdates } from './Updates.tsx';

const read = () => location.hash.replace(/^#\/?/, '').split('/');

function App() {
  const [route, setRoute] = useState(read);
  const [searching, setSearching] = useState(false);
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
  const title = `${percent === null ? '' : `${Math.floor(percent * 100)}% · `}${pageName(route[0])} · Proscenium`;
  useEffect(() => { document.title = title; }, [title]);

  useEffect(() => {
    const go = () => { setRoute(read()); scrollTo(0, 0); document.getElementById('content')?.focus({ preventScroll: true }); };
    addEventListener('hashchange', go);
    return () => removeEventListener('hashchange', go);
  }, []);

  useEffect(() => {
    // Dialogs keep the keyboard to themselves.
    const keys = (e: KeyboardEvent) => { if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k' && !document.querySelector('dialog[open]')) { e.preventDefault(); setSearching(true); } };
    addEventListener('keydown', keys);
    return () => removeEventListener('keydown', keys);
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

  const done = (result: ImportResult) => {
    setFiles(null);
    setVersion(v => v + 1);
    location.hash = result.runs.length === 1 ? `#/runs/${result.runs[0].id}` : '#/runs';
  };
  const [page, id, extra] = route;

  return (
    <>
      <Shell page={page} fresh={fresh} updates={updates} onUpdate={() => setUpdating(true)} onSearch={() => setSearching(true)} />
      <div id="content" tabIndex={-1}>
      <UpdateBanner status={updates.status} onOpen={() => setUpdating(true)} />
      {page === 'runs' && id ? <RunPage key={id + (extra ?? '')} id={id} pattern={extra} /> : page === 'runs' ? <RunsPage key={version} pipelines={pipelines.data?.pipelines ?? []} arrived={arrived} onImport={() => setFiles([])} /> : page === 'tests' && id ? <TestPage id={id} /> : page === 'pipelines' ? <PipelinesPage id={id} pipelines={pipelines} downloads={downloads} /> : page === 'services' ? <ServicesPage run={id === 'run' ? extra : undefined} /> : page === 'cron' ? <CronPage id={id} job={extra} /> : page === 'rules' ? <RulesPage area={id} /> : page === 'docs' ? <DocsPage id={id} dropped={pdfs} onTaken={() => setPdfs([])} /> : page === 'settings' ? <SettingsPage /> : page === 'environments' ? <EnvironmentsPage /> : page === 'suite' ? <SuitePage tab={id} /> : page === 'connections' ? <ConnectionsPage updates={updates} onUpdate={() => setUpdating(true)} /> : <DashboardPage key={`home${version}`} pipelines={pipelines} downloads={downloads} arrived={arrived} />}
      </div>
      {searching && <Search pipelines={pipelines.data?.pipelines ?? []} onClose={() => setSearching(false)} />}
      {page !== 'pipelines' && <DownloadDock downloads={downloads} />}
      {updating && <UpdateDialog updates={updates} onClose={() => setUpdating(false)} />}
      {files && <ImportDialog files={files} onFiles={setFiles} onClose={() => setFiles(null)} onDone={done} />}
      {dragging && <div className="drop-anywhere" aria-hidden="true"><strong>Drop to import</strong></div>}
    </>
  );
}

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
