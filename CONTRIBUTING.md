# Contributing

Issues and pull requests are welcome. For a large change, open an issue first so we can agree on the approach.

1. Run `bin/setup`.
2. Make the change, with a test for new behavior.
3. Run `npm run typecheck`, `npm test` and `npm run build`. None of them needs an account or spends money.
4. Open a pull request that says what changed and how you checked it.

## Ground rules

- Safety behavior must not get weaker by accident. Changes to `server/policy.ts`, `server/runner.ts`, sandbox options, approvals or credentials need tests, and the pull request should point them out.
- Never make a paid request in an automated test. Use the stand-in server in `tests/adapters.test.ts`.
- Do not add sign-in methods that a provider does not permit for third-party apps.
- Remove keys, private code and personal paths from logs and screenshots.

## Good places to start

Linux support (a sandbox to replace `sandbox-exec`, and a launcher), another provider adapter, and reliability testing of long sessions.

Contributions are accepted under the Apache License 2.0.
