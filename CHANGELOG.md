# Changes

The section for a version becomes its release notes, and is what people see in the app before they update. Keep it to plain bullet points.

## 1.4.2

- Reruns find your environments in more kinds of project: ones chosen by Playwright project, such as uat-adviser, ones with a settings file each, and ones read through your own helpers. Proscenium now asks Playwright when your code alone isn't enough
- If it still can't tell how your tests choose an environment, it asks you one question instead of making you list them all in Settings
- While your tests are being scanned, the page now shows that it's working, how far it has got and how long it has taken. Environments does the same
- When there's a new version, an Update button stays at the top of the menu, even after choosing Not now
- The menu shows which version you have, and you can check for a newer one there
- Fixed: short pages had gaps around the heading on phones

## 1.4.1

- New Services page, which looks through Datadog for services with errors in their logs, failed traces or alerting monitors, and puts the ones getting worse first. Open one to see what its errors say and where they happened
- From a run, see which services were failing while its tests ran
- You can add a Service failures tile to your dashboard
- More colours: Ocean, Sand, Slate, Midnight and Ember join Light, Dark and Plum. They're now small dots at the bottom of the menu
- Fixed: the number of healthy cron jobs could run to the edge of its card on the dashboard
- Fixed: the list of environments on the Settings page was laid out wrongly

## 1.4.0

- A new look, with Light, Dark and Plum colours. Choose one at the bottom of the menu
- The dashboard now starts with your pipelines' overall pass rate and how many cron jobs are healthy. If you've arranged your own dashboard it's kept, and you can switch to the new one from there
- See pass rates as dials, trends, a grid or a table. Choose Customise to pick the pipelines, the order and how many builds to go back
- Cron jobs show when each one worked, failed or didn't run. Open a job for its recent runs, and the tests that failed since it last worked
- A pipeline's page starts with its pass rate over time and what's failing
- The menu is now down the side, or along the bottom on a phone
- Search for any page, pipeline, run or test with Ctrl K
- Pass rates now include builds that passed, using the totals Azure DevOps already has. A build that Azure DevOps calls a success is now shown as failing if too few of its tests passed
- Rerunning a test now asks your own Playwright for it first, the way the Test suite page does, so exactly the right one runs
- A test that has moved to another file is still found, and its result says so. If it's been renamed, you're told the closest name
- If the test's file won't load, or your config no longer has the project it failed in, you're told before anything runs

## 1.3.2

- Fixed failures being called new, or seen before, by comparing them with other pipelines. A run is now only compared with earlier runs of its own pipeline, and the dashboard and run page always agree
- "Past results" on a test's page, and the last time it passed, now come from the same pipeline too

## 1.3.1

- The Test suite page now asks your own Playwright for its tests, the way the VS Code extension does, so it finds tests however they're made. No tests are run
- It finds Playwright configs with unusual names and in deeper folders, and uses the variables in VS Code's "playwright.env" setting
- If there's more than one config or environment, choose which to use at the top of the page
- A test file that won't load no longer hides the others, and the page says what went wrong

## 1.3.0

- New Test suite page, which reads your copy of the tests without running anything. It lists every test, and points out ones worth a look: tests that check nothing, checks that aren't waited for, test.only left in, skipped tests, fixed waits, fragile selectors, tests with the same steps, and helpers nothing uses
- It's compared with your imported runs, to show flaky tests beside likely causes in their code, and tests that no imported run includes
- API coverage: see which endpoints in your API documents your tests call, and which they don't

## 1.2.0

- See the addresses a failing test uses, worked out from your Playwright config and your tests' code without running the test. Open one to see how it's put together, and the file and line each piece comes from
- If a test failed somewhere other than its environment's addresses, its page says so
- The rerun panel shows the address a rerun will go to before you start it
- A new Environments page lists the addresses your tests use in each environment. Open it from Connections
- Proscenium can now recognise the environment a test failed in by its address, even when the address doesn't include the environment's name
- Fixed: ticking several environments quickly on a failing test's page could undo one of them
- Your Playwright config is only loaded for environments where you've allowed reruns. Passwords and tokens in addresses are hidden

## 1.1.4

- Choose what counts as a failing pipeline: set the percentage of tests that has to pass on the Pipelines page. A pipeline can have its own. Until you change it, one failed test still counts as failing
- Pass percentages also show for failed builds you haven't imported, when the pipeline publishes its test results to Azure DevOps
- Choose a Datadog environment and services from dropdowns on the Cron jobs page, filled in from your Datadog account
- The same dropdowns are in Settings, for what new cron dashboards start with
- The Failing now tile is now called Failing tests, as it lists every failed test whatever the percentage

## 1.1.3

- Change your settings inside Proscenium, with no need to edit the .env file by hand. Open Connections, then choose Edit settings
- Settings are used as soon as you save them. Only the port and data folder need a restart
- Saved logins are never shown on the page. You can replace or remove them

## 1.1.2

- Reruns now work out the environment, type of user and config from the pipeline that ran the test, so there's usually nothing to set but the folder
- Choose which environments reruns may use, from the ones Proscenium finds. None are allowed until you tick them
- Reruns work when a repo has several Playwright configs, as long as the pipeline names the one it uses

## 1.1.1

- Start from a dashboard of all your pipelines: which are failing, what's failing in them, and which tests are flaky
- Make the dashboard your own: add, remove, resize and drag tiles, and choose which pipelines each one covers
- Paste many Azure DevOps links at once, or link to a project and tick the pipelines you want
- Give each pipeline a name your team will recognise
- See every pipeline's recent builds on one page, and open one for its history
- Import the latest results of several pipelines with one button
- Importing a report file by hand has moved to the Runs page, and you can still drop files anywhere

## 1.1.0

- See which parts of an investment platform a run's failures affect, such as ISAs, pensions or client money, with the most serious first
- Find out when a test expects an old tax-year figure, or when the app is using one
- Browse the UK rules behind this on the new Rules page, each with its official source and the date it was checked
- Add your own platform's fees, cut-off times and product rules in a file on your computer
- Rerun a failed test on your PC, against the environment it failed in
- Add a PDF of any system's API documentation, and see what it says when a test's call to that system fails
- Set up a certificate, or a username and password, for each system you test, and check that it works
- See the API calls each test made, starting with the ones most likely to have caused the failure

## 1.0.0

- Update Proscenium from inside the app, with no git or npm needed
- See when Azure DevOps has new builds with test reports, without opening each pipeline
- Watch large reports download, with speed and time left, while you carry on using other pages
- Set up cron job dashboards by picking from a list, or show every job in one click
- Long downloads are no longer cut off after 30 minutes, and dropped ones are tried again
