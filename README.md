# Proscenium

Shows how your Playwright pipelines are doing, and what broke in each run. It groups failures that share an error, compares them with earlier runs, and keeps the trace, screenshot and error together.

## Install

You need [Node](https://nodejs.org) 22.18 or later.

1. Download the zip from the [latest release](https://github.com/jcjf-source/proscenium/releases/latest) and unzip it somewhere you can write to, such as your user folder.
2. Run `start.cmd`. On Mac or Linux, run `node launcher.mjs`.
3. Open http://localhost:4600. Paste links to your pipelines to begin, or load sample runs from the **Runs** page to look around first.

Moving from an older copy? Put its `.env` file and `data` folder next to `start.cmd` first.

## Updates

Proscenium checks GitHub for a new version when it starts and every few hours, and shows what's changed. It never updates by itself: choose **Update** at the top of the menu and it downloads the new version, checks it against the release, and restarts. If the new version doesn't start, it goes back to the one you had. Your settings and runs are kept.

The check sends nothing about you or your data. To turn it off, set `PROSCENIUM_UPDATES=off`.

## Dashboard

The first page starts with the pass rate across all your pipelines and how many cron jobs are healthy. Below that are each pipeline's pass rate, as dials, trends, a grid or a table, and when each cron job ran. Open any pipeline or job for more.

Choose **Customise** to add, remove, resize or drag tiles, including ones for what's failing now, flaky tests and recent runs. **Options** on a tile sets its title and which pipelines it covers, so you can have one tile per team or per product. On **Pass rates** it also sets the order, how many builds to go back, and whether to show only pipelines below the pass mark.

The overall pass rate adds up the newest build of each pipeline from the last 14 days. A pipeline whose test results aren't known is left out, and the tile says so.

Press **Ctrl K** to search for a page, pipeline, run or test. To change the colours, choose one of the dots at the bottom of the menu.

The state of a pipeline comes from its newest finished build. Test counts, errors and flaky tests need that build's results to be imported.

## Settings

Open **Connections** and choose **Edit settings**. Everything there is optional, and is used as soon as you save it, apart from the port and data folder, which need a restart.

Settings are kept in a file called `.env`, next to `start.cmd`. Logins in it are plain text, so keep it private. The page never shows a saved login: you can only replace or remove it. If you save an address that would send a saved login somewhere new, it asks first.

You can also edit the file yourself. `.env.example` lists every setting. Afterwards, choose **Use the changes** on the settings page, or restart. Your comments, and anything else in the file, are kept when the page changes it. Real environment variables win over the file.

The **Connections** page checks the settings and connections. To check them from a terminal, run `node launcher.mjs doctor`.

Behind a proxy, set `HTTPS_PROXY` and `NODE_USE_ENV_PROXY=1` in your shell, not in `.env`: Node reads them before the file is loaded. Certificates trusted by the operating system are trusted here too.

## What you can import

Results usually come from [your pipelines](#azure-devops). To add a report by hand, drop it anywhere in the app or use **Import a report file** on the **Runs** page.

| File | Notes |
| --- | --- |
| Blob report zips | Drop all the shards together to merge them into one run |
| HTML report | Zip the whole `playwright-report` folder to keep traces and screenshots |
| JSON report | Zip it with `test-results` to keep attachments |
| Pipeline artifact zip | Reports are found at any folder level, including zips inside zips |

Blob reports are merged by the Playwright version installed here, which must be at least as new as the one that made them. New releases of Proscenium bring a newer one. If you run from source: `npm install @playwright/test@latest`

## Rules for UK investment platforms

When a run tests an investment platform, Proscenium shows which areas its failures touch, such as ISAs, pensions or client money. It finds them by looking for words in test names, folders and errors, so clear test names give better results. Runs for other kinds of site look the same as before.

It also compares the amounts that failing tests expect with the official figures on the day of the run. If a test still expects last year's allowance, it says so. Tests that set their own date can be judged wrongly, as only the run's date is known.

The **Rules** page lists every rule with its source and the date it was checked. **This is a guide for testing, not compliance advice.** It leaves out many exceptions, and someone who knows the area should review it before you rely on it.

To add your own rules, choose **Make a starter file** on that page. It creates `my-rules.json` next to `.env`, which updates never touch. Each rule needs a `title`, `area`, `words` to look for and the `rule` itself. `figures` and `link` are optional. To share one file with your team, set `PROSCENIUM_RULES` to its path.

## Rerunning a failed test

A failing test's page has **Rerun this test**, which runs just that test on your PC with your own copy of the tests. Set `RERUN_FOLDER` in `.env` to that copy, with its packages and browsers installed. Leave it out if `TEST_REPO` is already a folder.

Proscenium then works out how the test was run:

1. From the build it came from: the pipeline, its parameters, and the command in its logs.
2. Failing that, from the pipeline YAML in your folder. It follows templates, loops, matrices and npm scripts.
3. Failing that, from your Playwright config and the names of files such as `.env.test` or `configuration/uat.json`.
4. Failing that, by asking your own Playwright. It loads your config with no environment chosen, which shows the projects it has, such as `uat-adviser`, and which variables your code reads. No tests are loaded or run.

If it still can't tell, the page asks which variable chooses the environment and what the environments are called. You only answer once. You can also change it there later, under **Where reruns are allowed**.

It takes the environment, the type of user and any other variables from there, and matches the environment's name against the address the test failed on. Your config still loads its own `.env` files and logins. The page shows what it will use before you run anything.

**Reruns aren't allowed anywhere until you tick an environment on that page.** The test runs for real, so leave out production, and any environment whose data matters.

If a variable can't be worked out, such as a secret, the page names it. Add it to `.env` as `RERUN_SET_NAME=value`. If you'd rather set environments yourself, list them:

```
RERUN_1_NAME=Test
RERUN_1_URL=https://test.example.com
RERUN_1_SET_BASE_URL=https://test.example.com
```

- `RERUN_1_URL` lets Proscenium recognise where a test failed and choose that environment for you. The address comes from the trace, or from the error if there's no trace.
- Anything after `RERUN_1_SET_` is passed to your tests as a variable. Use the ones your Playwright config reads.
- Environments listed in `.env` don't need ticking.
- After a rerun, Proscenium checks the address the test really used and warns you if it looks like a different environment.
- The test runs for real, so anything it creates or changes stays. Sign-in steps it depends on run first.
- Values whose names contain words such as `PASSWORD`, `TOKEN` or `KEY`, here or in the environment's own `.env` file, are hidden in the saved results, but a trace can still show what was typed.
- Before a rerun, Proscenium asks your own Playwright for the test, as the Test suite page does. If the test has moved to another file it's still found, and if it's been renamed you're told the closest name.
- Reruns have their own trace and evidence. They don't count towards your run history, and the last 5 are kept.

## Checking your test suite

The **Test suite** page reads your copy of the tests and shows what's in it, what's worth a look, and which documented API endpoints your tests call. It needs `RERUN_FOLDER`, or `TEST_REPO` set to a folder. It's read again when the code changes.

The list of tests comes from your own Playwright, the way the VS Code extension gets it, so run `npm install` there first. That loads your config and test files, but runs no tests. Variables in VS Code's `playwright.env` setting are used too. If Playwright can't give a list, the page says why and reads the code instead.

If you have several configs or environments, choose which to use at the top of the page. An environment is only used without asking if reruns are already allowed on it.

- **Worth a look** covers tests that check nothing, checks missing `await`, `test.only`, skipped tests, fixed waits, fragile selectors, tests with the same steps, and helpers nothing uses. Each shows the file and line, and the tests that reach it.
- **Compared with your runs**, it also shows flaky tests with likely causes in their code, and tests missing from your 50 most recent imported runs.
- **API coverage** needs an API document. Calls in your tests' code are matched to its endpoints, ignoring differences between environments, such as `api.uat.example.com` and `api.sit.example.com`. Calls your app's own pages make are only seen in recorded traces.
- A call shows that a test uses an endpoint, not how well it's tested. This isn't code coverage, which has to be measured while the app runs.
- These are pointers, not rules. Code that's built very indirectly may be missed, and the page says when it couldn't follow something.

## Where your tests go

A failing test's page lists the addresses that test uses, and the **Environments** page (open it from Connections) lists them for every environment. Open an address to see how it's put together, with the file and line each piece comes from. This needs your own copy of the tests with `npm install` done, the same as reruns.

- **The base address comes from Playwright.** Proscenium loads your Playwright config for an environment, without loading or running any tests. That runs your own config code, so it's only done with an environment's settings where you've allowed reruns.
- **The steps come from reading your code**: tests, hooks, fixtures, page objects, helpers, and JSON or YAML files. Nothing is run for this, `.env` files aren't opened, and nothing outside your repository is read.
- Anything that's only known while a test runs, such as an ID, is shown as a gap like `{account.id}`. Very indirect code may only be followed part of the way, so the list can be incomplete.
- Passwords, tokens and sign-in details in addresses are hidden.
- If a test failed at an address that doesn't belong to its environment, its page says so. It could be a wrong setting, or a redirect.

## API docs

Drop a PDF of a system's API documentation anywhere in the app, or add it on the **API docs** page. Proscenium lists the endpoints it finds. Each document has the addresses its system runs at, so several systems can be kept apart. When a test calls one of those addresses and fails, the test's page shows what the document says about the call and the status it returned.

The calls come from the Playwright trace, so tests need tracing on, at least for failures. Without one, only a call named in the error can be shown. The PDF needs selectable text, so scanned pages can't be read. If you save it from Swagger or ReDoc, expand every section first, or only the endpoint names are included. Layouts vary, so check the list of endpoints against the document.

### Signing in to those systems

If a system needs a certificate, a username and password, or both, set them in `.env` with `API_1_URL`, `API_1_CERT` and so on. See `.env.example` for the full list. The API docs page then has a **Check connection** button for that system.

- Certificates can be `.pfx`, `.p12` or `.pem`. One that's installed in Windows must be exported to a file first.
- The username and password are sent as HTTP Basic sign-in. APIs that hand out a token aren't supported yet.
- Logins are sent only to the address in `.env`, over https, and only when you choose **Check connection**. Playwright tests don't use them: they need their own settings.

## Azure DevOps

Paste links on the **Pipelines** page, as many as you like, one per line. Project, pipeline, build, pull request and repo links all work. For a project or repo, you can tick the pipelines you want. Each gets a name you can change, then or later, and a name typed before a link is used too.

Links can also go in `ADO_LINKS`, which is the only way to add ones from your own Azure DevOps Server. You can still name those on the Pipelines page.

Each build shows which artifacts look like Playwright reports, judged by name. Only those are downloaded, and shards are merged into one run. If they turn out to hold no report, the build's other artifacts are tried. A build is only imported once.

Imports queue up and carry on whichever page you're on, but stop if you close Proscenium itself. A build's artifacts download three at a time, and one that drops is tried again from the start, up to three times. Artifacts over `PROSCENIUM_MAX_UPLOAD_MB` are left out, and the page says so before you import.

Proscenium looks for new builds when it starts, and every five minutes while it's open. The count beside **Pipelines** is builds with test reports that have finished since you last opened that pipeline's page, or chose **Mark as seen**. Builds from before you added a pipeline aren't counted. Nothing is downloaded until you choose **Import**. Builds whose artifact names don't look like test reports, such as `drop`, aren't counted.

A pipeline is **failing** when fewer than a set percentage of its tests pass. It starts at 100%, so one failed test is enough. Change it at the top of the **Pipelines** page, or on a pipeline's own page to give that one its own. Tests that passed on a retry count as passes, and skipped tests aren't counted. A build that broke without any test failing is always failing.

For builds you haven't imported, the percentage comes from the results the pipeline publishes to Azure DevOps, if it does. Otherwise the pipeline says it needs importing before Proscenium can tell.

Sign in with `az login`, or set `ADO_PAT`. A token needs Test Management (read) for those percentages. Nothing in Azure DevOps is changed.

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

Choose an environment and services at the top of a dashboard to show only jobs with those `env` and `service` tags. Each dashboard remembers its own. The lists come from the last day of your logs and traces, and from cron job metrics, using whichever of those your application key can read. You can type one that isn't listed. Kubernetes jobs only have these tags if they're labelled with `tags.datadoghq.com/env` and `tags.datadoghq.com/service`, or the Datadog agent adds them. Monitors need the tags on the monitor itself.

Kubernetes results are worked out from how long ago each job last started and last succeeded. For jobs that run more often than Datadog's data points, single failures can be missed. Nothing in Datadog is changed.

### Finding failing services

The **Services** page looks through Datadog for services that are going wrong: errors in their logs, failed operations in their traces, and monitors that are alerting. It compares the last hour, day or week with the same length of time before, and puts anything new, rising or alerting first. Open a service to see what its errors say and where they happened.

Choose an environment and services at the top, or leave them open to look at everything. It starts with the usual ones from Settings and remembers what you choose. If Datadog hasn't heard from a service you chose in the last day, the page says so, as silence doesn't mean it's fine.

- From a run, choose **Service failures at the time** to see what else was failing while its tests ran. Monitors aren't included there, as they only show how things are now, and it can't tell whether a quiet service was sending anything.
- For the dashboard, choose **Customise** and add **Service failures**.
- The application key needs `logs_read_data`, `apm_read` and `monitors_read`. If one is missing, the page says what it couldn't check.
- Traces are only counted if Datadog kept them, so their numbers can be lower than the real ones.
- Error messages are shown, with logins hidden where they're recognised, but never saved.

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
