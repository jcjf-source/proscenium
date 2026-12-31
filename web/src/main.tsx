import '@fontsource-variable/instrument-sans/index.css';
import '@fontsource-variable/jetbrains-mono/index.css';
import './styles.css';
import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { ImportResult } from '../../shared/types.ts';
import { Logo } from './bits.tsx';
import { ConnectionsPage } from './ConnectionsPage.tsx';
import { CronPage } from './CronPage.tsx';
import { ImportDialog } from './ImportDialog.tsx';
import { PipelinesPage } from './PipelinesPage.tsx';
import { RunPage } from './RunPage.tsx';
import { RunsPage } from './RunsPage.tsx';
import { TestPage } from './TestPage.tsx';

const read = () => location.hash.replace(/^#\/?/, '').split('/');

function App() {
  const [route, setRoute] = useState(read);
  const [theme, setTheme] = useState(document.documentElement.dataset.theme);
  const [files, setFiles] = useState<File[] | null>(null);
  const [dragging, setDragging] = useState(false);
  const [version, setVersion] = useState(0);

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
      setFiles(f => [...(f ?? []), ...dropped]);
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
    location.hash = result.runs.length === 1 ? `#/runs/${result.runs[0].id}` : '#/';
  };
  const [page, id] = route;

  return (
    <>
      <header className="bar">
        <a className="brand" href="#/"><Logo />Proscenium</a>
        <nav aria-label="Main"><a href="#/" aria-current={page === '' ? 'page' : undefined}>Runs</a><a href="#/pipelines" aria-current={page === 'pipelines' ? 'page' : undefined}>Pipelines</a><a href="#/cron" aria-current={page === 'cron' ? 'page' : undefined}>Cron jobs</a><a href="#/connections" aria-current={page === 'connections' ? 'page' : undefined}>Connections</a></nav>
        <button className="icon" onClick={flip} aria-label={`Switch to ${theme === 'light' ? 'dark' : 'light'} theme`} title={`Switch to ${theme === 'light' ? 'dark' : 'light'} theme`}>
          <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.700" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            {theme === 'light' ? <path d="M16.500 11.800A7 7 0 0 1 8.200 3.500a7 7 0 1 0 8.300 8.300z" /> : <><circle cx="10" cy="10" r="3.400" /><path d="M10 2v1.600M10 16.400V18M2 10h1.600M16.400 10H18M4.350 4.350l1.130 1.130M14.520 14.520l1.130 1.130M4.350 15.650l1.130-1.130M14.520 5.480l1.130-1.130" /></>}
          </svg>
        </button>
        <button className="button" onClick={() => setFiles([])}>Import</button>
      </header>
      {page === 'runs' && id ? <RunPage key={id} id={id} /> : page === 'tests' && id ? <TestPage id={id} /> : page === 'pipelines' ? <PipelinesPage /> : page === 'cron' ? <CronPage id={id} /> : page === 'connections' ? <ConnectionsPage /> : <RunsPage key={version} onImport={() => setFiles([])} />}
      {files && <ImportDialog files={files} onFiles={setFiles} onClose={() => setFiles(null)} onDone={done} />}
      {dragging && <div className="drop-anywhere" aria-hidden="true"><strong>Drop to import</strong></div>}
    </>
  );
}

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
