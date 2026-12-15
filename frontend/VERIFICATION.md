# Talker frontend verification

From this directory with the existing dependencies, run:

```sh
npm test
npm run test:functions
npm run build
```

The function tests also require Python on PATH. CI runs the mocked speech
suite in ../backend with its Python dependencies. No provider keys are needed.

For visual changes, compare empty, short and scrolling conversations at desktop
and phone widths. Exercise appearance controls, text scaling, Markdown and
composer states. Keep screenshots outside the published site and record which
APIs were simulated. See ../docs/manual-checks.md for hardware and service checks.

After building, run `node tests/appearance.cjs` with an existing Playwright
installation on `NODE_PATH` and its Chromium available. It serves the local
build through request interception, mocks session and chat, and checks
rendered colors, reset and narrow-screen draft resizing without a server.
