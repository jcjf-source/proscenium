# Proscenium

Shows what broke in a Playwright run. It groups failures that share an error, compares them with earlier runs, and keeps the trace, screenshot and error together.

## Install

You need [Node](https://nodejs.org) 22.18 or later.

1. Download the zip from the [latest release](https://github.com/jcjf-source/proscenium/releases/latest) and unzip it somewhere you can write to, such as your user folder.
2. Run `start.cmd`. On Mac or Linux, run `node launcher.mjs`.
3. Open http://localhost:4600. Choose **Try it with sample runs** if you don't have a report to hand.

Moving from an older copy? Put its `.env` file and `data` folder next to `start.cmd` first.

## Updates

Proscenium checks GitHub for a new version when it starts and every few hours, and shows what's changed. It never updates by itself: choose **Update** and it downloads the new version, checks it against the release, and restarts. If the new version doesn't start, it goes back to the one you had. Your settings and runs are kept.

The check sends nothing about you or your data. To turn it off, set `PROSCENIUM_UPDATES=off`.

## Settings

Copy `.env.example` to `.env`, next to `start.cmd`. Everything in it is optional. Real environment variables win over the file.

The **Connections** page checks the settings and connections. To check them from a terminal, run `node launcher.mjs doctor`.

Behind a proxy, set `HTTPS_PROXY` and `NODE_USE_ENV_PROXY=1` in your shell, not in `.env`: Node reads them before the file is loaded. Certificates trusted by the operating system are trusted here too.

## What you can import

Drop files anywhere in the app.

| File | Notes |
| --- | --- |
| Blob report zips | Drop all the shards together to merge them into one run |
| HTML report | Zip the whole `playwright-report` folder to keep traces and screenshots |
| JSON report | Zip it with `test-results` to keep attachments |
| Pipeline artifact zip | Reports are found at any folder level, including zips inside zips |

Blob reports are merged by the Playwright version installed here, which must be at least as new as the one that made them. New releases of Proscenium bring a newer one. If you run from source: `npm install @playwright/test@latest`

## Azure DevOps

Put links in `ADO_LINKS`, or paste them on the **Pipelines** page. Project, pipeline, build, pull request and repo links all work, including from your own Azure DevOps Server.

Each build shows which artifacts look like Playwright reports, judged by name. Only those are downloaded, and shards are merged into one run. If they turn out to hold no report, the build's other artifacts are tried. A build is only imported once.

Imports queue up and carry on whichever page you're on, but stop if you close Proscenium itself. A build's artifacts download three at a time, and one that drops is tried again from the start, up to three times. Artifacts over `PROSCENIUM_MAX_UPLOAD_MB` are left out, and the page says so before you import.

Proscenium looks for new builds when it starts, and every five minutes while it's open. The count beside **Pipelines** is builds with test reports that have finished since you last opened that page. Nothing is downloaded until you choose **Import**. Builds whose artifact names don't look like test reports, such as `drop`, aren't counted.

Sign in with `az login`, or set `ADO_PAT`. Nothing in Azure DevOps is changed.

## Test repository

Set `TEST_REPO` to an Azure DevOps or GitHub link, or a local folder. This is the only feature that needs git installed. Each test then shows its code, and what changed in the repo since it last passed. Links are copied into `data/repos/`; a local folder is read where it is, and never changed.

If the build's commit isn't in that repo, because the pipeline builds the app and not the tests, commits are matched by date instead. The page says when that happens.

## Cron jobs

A dashboard on the **Cron jobs** page can mix three things:

| Source | What it shows |
| --- | --- |
| Kubernetes cron jobs | Every job matching some tags. Needs Datadog's Kubernetes State Metrics |
| Datadog monitors | The state of monitors you already have |
| A job from logs | Runs of any other job, found with a log search |

Kubernetes results are worked out from how long ago each job last started and last succeeded. For jobs that run more often than Datadog's data points, single failures can be missed. Nothing in Datadog is changed.

## Your data

- Everything stays in `data/` on this machine, including the copy of the test repository. Your reports aren't uploaded anywhere.
- The app only listens on localhost and has no login.
- Tokens, cookies and passwords are removed from error text, console output and text attachments on import. This is best effort. **Traces, screenshots and videos are stored as they are**, and can contain secrets.

## Development

To run from source, clone the repository, then:

```
npm install
npm run build
npm start          # settings and data go in the project folder
```

Other commands:

```
npm run dev        # http://localhost:4601, reloads on change
npm test
npm run typecheck
npm run samples    # regenerates samples/ using Microsoft Edge, takes about a minute
```

`sample/` is the demo site and test suite behind the sample runs. See `PLAN.md` for what comes next.

To release a version, add a section to `CHANGELOG.md` and commit it, run `npm version 1.2.3`, then `git push --follow-tags`. GitHub runs the tests, builds the zip and publishes it. `npm run package` builds the same zip locally.
