# Proscenium

Shows what broke in a Playwright run. It groups failures that share an error, compares them with earlier runs, and keeps the trace, screenshot and error together.

## Run it

Needs Node 22.18 or later.

```
npm install
npm run build
npm start
```

Then open http://localhost:4600. Choose **Try it with sample runs** if you don't have a report to hand.

## Settings

Copy `.env.example` to `.env`. Everything in it is optional. Real environment variables win over the file.

`npm run doctor` checks the settings and connections. The same checks are on the **Connections** page.

Behind a proxy, set `HTTPS_PROXY` and `NODE_USE_ENV_PROXY=1` in your shell, not in `.env`: Node reads them before the file is loaded. Certificates trusted by the operating system are trusted here too.

## What you can import

Drop files anywhere in the app.

| File | Notes |
| --- | --- |
| Blob report zips | Drop all the shards together to merge them into one run |
| HTML report | Zip the whole `playwright-report` folder to keep traces and screenshots |
| JSON report | Zip it with `test-results` to keep attachments |
| Pipeline artifact zip | Reports are found at any folder level, including zips inside zips |

Blob reports are merged by the Playwright version installed here, which must be at least as new as the one that made them. To update it: `npm install @playwright/test@latest`

## Your data

- Everything stays in `data/` on this machine. Nothing is uploaded.
- The app only listens on localhost and has no login.
- Tokens, cookies and passwords are removed from error text, console output and text attachments on import. This is best effort. **Traces, screenshots and videos are stored as they are**, and can contain secrets.

## Development

```
npm run dev        # http://localhost:4601, reloads on change
npm test
npm run typecheck
npm run samples    # regenerates samples/ using Microsoft Edge, takes about a minute
```

`sample/` is the demo site and test suite behind the sample runs. See `PLAN.md` for what comes next.
