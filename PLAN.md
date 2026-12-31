# Plan

**Goal:** given a test run, show which failures are real, flaky or environmental, with the evidence attached.

The tests, Datadog and Azure DevOps are on a different machine from the one this is developed on. So settings live in `.env`, each stage works without the next one, and `npm run doctor` is the first thing to run over there.

## 1. Import and group (built)

- Blob, HTML and JSON reports, including nested zips
- Failures grouped by error, with history across runs
- Trace viewer, screenshots and console output for each attempt
- Connection checks for Azure DevOps and Datadog

Grouping works on error text, so it finds patterns, not root causes. In the sample run "Nightly 1045", one payment outage shows up as two patterns: a missing confirmation message, and a 503 from the API. Joining those is what stage 3 is for.

**Before moving on:** import a few real reports. Check that the grouping makes sense and that `doctor` passes on the target machine.

## 2. Import from Azure DevOps

- List recent pipeline runs and import their report artifacts without downloading by hand
- Record the build, branch and commit
- Sign in with `az login`, or `ADO_PAT` where the CLI isn't available. Read-only.

**Needs:** the pipeline names, and the artifact name the reports are published under.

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
