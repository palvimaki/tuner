# tuner.fi

A guitar tuner that runs completely in the browser. Read `README.md` for the layout and the privacy promise.

## Commands

Use Node 22, as the GitHub checks do.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm test
npm run build
```

## Rules

- Microphone audio never leaves the device. Add no analytics, telemetry, upload or runtime dependency.
- The only network calls are the version check and the cache of static files.
- Keep offline use, the AudioWorklet and the accuracy and speed limits in the tests.
- Branch from `dev` and open pull requests against `dev`.

## Cloud agent sessions

- Start from the current `dev`. The three commands above are the complete setup and check. They need no administrator rights.
- Run `npm test` and `npm run build` separately, so that one failure does not hide the other.
- The speed test in `test/e2e/shipped-worklet.test.ts` (below 1 ms per step) can fail on a slow cloud processor. On 2026-12-26 it took 1.5 to 2.1 ms there and passed on GitHub. Report it, and do not raise the limit. All other tests must pass.
- Real microphones, Safari, phones and the installed app need real devices, not the cloud.
- Report the commit, commands, exit codes and counts. Do not merge or deploy.
