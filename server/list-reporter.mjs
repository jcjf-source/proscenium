// Runs inside the user's own Playwright, which has loaded their config and test files. It passes back
// the list of tests, as an editor's test explorer would show it. No tests are run.
export default class {
  errors = [];
  onBegin(config, suite) {
    this.dirs = [...new Set(config.projects.map(p => p.testDir))];
    this.tests = suite.allTests().map(t => {
      let file = t.parent;
      while (file && file.type !== 'file') file = file.parent;
      return { title: t.title, path: t.titlePath().slice(3, -1), project: t.titlePath()[1] ?? '', file: file?.location?.file ?? t.location.file, at: t.location.file, line: t.location.line, skipped: t.expectedStatus === 'skipped' };
    });
  }
  onError(error) { if (this.errors.length < 500) this.errors.push({ message: String(error.message ?? error.value ?? '').slice(0, 2000), file: error.location?.file ?? null }); }
  async onEnd() { if (process.send) await new Promise(done => process.send({ tests: this.tests ?? null, dirs: this.dirs ?? [], errors: this.errors }, () => done())); }
  printsToStdio() { return true; }
}
