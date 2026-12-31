# Plan

**Goal:** given a test run, show which failures are real, flaky or environmental, with the evidence attached.

The tests, Datadog and Azure DevOps are on a different machine from the one this is developed on. So settings live in `.env`, each stage works without the next one, and the Connections page is the first thing to look at over there.

## 1. Import and group (built)

- Blob, HTML and JSON reports, including nested zips
- Failures grouped by error, with history across runs
- Trace viewer, screenshots and console output for each attempt
- Connection checks

Grouping works on error text, so it finds patterns, not root causes. In the sample run "Nightly 1045", one payment outage shows up as two patterns: a missing confirmation message, and a 503 from the API. Joining those is what stage 3 is for.

## 2. Connect (built, not yet tried against real services)

- Azure DevOps: takes project, pipeline, build, pull request and repo links, and imports the report artifacts from their builds
- Test repository: each test's code, and what changed since it last passed
- Cron job dashboards from Datadog: Kubernetes metrics, monitors and log searches

All of it is read-only. It was built from the public API documentation and tested against stand-ins, so expect to adjust something on first contact.

**Before moving on:** open the Connections page on the target machine, import a few real builds, and compare a cron dashboard with what Datadog and the cluster say.

## 2b. Know the domain (built)

- UK investment platform rules with sources and dates, matched to failing tests by words, not AI
- Figures checked against the date of the run
- The user's own rules, in a file outside the project
- API documentation read from PDFs, matched to the calls in each trace

The rules need checking again after each Budget and before each 6 April. Update `server/rulebook.ts` from the sources it names, then move its date.

## 3. Match failures to Datadog

- A small Playwright fixture gives each test a trace ID, sends it to our own API hosts only, and attaches it to the report
- For each failure, fetch the matching backend trace and error logs, and save them before Datadog's retention removes them
- Merge patterns that share a backend error

**Needs:** permission to add the fixture to the test repo, and APM traces for the services under test. With logs only, matching falls back to time and service, which is unreliable when tests run in parallel.

## 4. Explain

- Rules first: passed on retry, 5xx in the trace, slow element with a healthy backend
- Claude for what the rules can't settle, with an answer that cites its evidence
- Measured against failures labelled by hand before anyone relies on it

**Needs:** approval to send redacted failure data to an LLM.

## 5. Act

- Create or link Azure DevOps bugs and comment on pull requests, always with a preview first

## Decisions

| Decision | Why |
| --- | --- |
| Playwright merges blob reports | The format is private to Playwright and changes between versions |
| SQLite, using Node's built-in driver | No server and nothing to compile on a locked-down machine |
| REST for Azure DevOps, `az` only for sign-in | The CLI covers little of the test and artifact APIs |
| Localhost only | There is no login. Sharing it with a team would need hosting and sign-in |
