# Testing guide

Use this guide from the repository root. The project uses Node.js 22, matching CI.

## Set up

Install the pinned dependencies once:

```sh
npm ci
```

## Run the full non-browser checks

```sh
npm run check
```

This is the build gate. It checks JavaScript syntax, request policy, SEO, assets, curriculum, and app contracts, then runs every top-level `tests/*.test.js` test. A nonzero exit status means a check or test failed.

## Run Node.js tests

Run the test files without the extra validation scripts:

```sh
npm test
```

Add non-browser tests under `tests/` with the `.test.js` suffix. The test command discovers top-level files matching `tests/*.test.js`.

## Run tests with coverage

Node.js 22 includes the experimental test coverage reporter. Run all top-level Node.js tests and print line, branch, and function coverage in the terminal:

```sh
node --test --experimental-test-coverage tests/*.test.js
```

To run coverage for one test file, pass that file's path:

```sh
node --test --experimental-test-coverage tests/progress-store.test.js
```

Replace the example path with the test file you want to measure. Coverage output appears after the test results. These commands cover the Node.js test run only; they do not include browser tests.

## Run browser tests

For changes affecting browser behavior, run:

```sh
npm run test:ui
```

This starts a temporary local server and runs the tests in `tests/ui/` using headless Chrome or Chromium through the Chrome DevTools Protocol. It checks navigation at desktop and phone widths and multiple tabs sharing progress storage. Set `CHROME_PATH` if Chrome is not found. The browser suite is separate from `npm run check` because the Vercel build has no browser.

## Review changes manually

Automated tests do not replace accessibility, device, or infrastructure checks. For UI changes, exercise fresh, partial, and complete progress; locked and legacy links; storage failures; Court Lab gates; modal focus; keyboard input; small screens; zoom; reduced motion; and failed images. For infrastructure changes, check response headers, allowed and denied requests, and robots and sitemap responses. Use `git diff --check` to check documentation and patch formatting.

GitHub Actions runs `npm run check` and `npm run test:ui` on Node.js 22 for pull requests and pushes to `main`. Security workflows also run npm audit, CodeQL, and Gitleaks.
