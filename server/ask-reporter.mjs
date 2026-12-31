// Runs inside the user's own Playwright, which has just loaded their config. It passes back what
// the config worked out. No tests are loaded or run. Private values never leave this process.
const PRIVATE = /pass|pwd|secret|token|key|cred|auth|conn/i, LOGIN = /:\/\/[^/\s@]+@|(?:password|pwd|secret|accountkey|token)\s*=/i;

export default class {
  onBegin(config) {
    const vars = {}, hidden = [];
    for (const [name, value] of Object.entries(process.env)) if ((PRIVATE.test(name) && !/^https?:\/\/[^@?\s]*$/i.test(value)) || LOGIN.test(value)) hidden.push(name); else vars[name] = value;
    const projects = config.projects.map(p => ({ name: p.name ?? '', baseURL: typeof p.use?.baseURL === 'string' ? p.use.baseURL : null }));
    this.sent = new Promise(done => { if (process.send) process.send({ projects, vars, hidden }, () => done()); else done(); });
  }
  async onEnd() { await this.sent; }
  printsToStdio() { return true; }
}
