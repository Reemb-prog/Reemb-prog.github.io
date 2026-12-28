---
title: "Running Only Affected Tests Without Skipping Safety"
description: "Learn how to scope Vitest and Playwright test runs to changed files for fast local feedback, while knowing exactly when the full suite must still run."
date: 2026-12-28
category: development
tags: Vitest, Playwright, Testing, TypeScript
slug: running-only-affected-tests-without-skipping-safety
generated: gemini-3.8-flash
---

Waiting three minutes for a full test suite after tweaking a single validation helper kills your focus. In an ideal setup, your test runner tells you if you broke anything within two seconds of saving, without you having to manually remember which spec files cover that code. The problem is making that feedback loop fast without quietly eroding your safety net.

Selective test execution solves this by running only the tests that have a reason to care about your changes. Doing it well requires understanding how unit runners trace your code, why browser tests cannot use the same trick, and where static boundaries fall apart.

## The cost of running everything

In our team, I lead four developers who each use an AI coding agent on a single shared codebase built with Next.js, TypeScript, Zod, Vitest, and Playwright. When multiple people and agents are generating commits, test execution speed determines whether testing actually happens before pushing.

If running tests takes several minutes, people stop running them locally. They use git flags like `--no-verify`, push blind, and wait for CI to report what went wrong. That shifts the feedback loop from your local terminal to an asynchronous GitHub Actions tab ten minutes later. By the time the failure shows up, the developer has already switched contexts or moved on to another task.

Running everything on every keystroke is wasteful. Running nothing is reckless. The middle ground is scoping runs to affected code during rapid iteration, while keeping clear rules for when the full suite must take over.

## Scoping unit and integration tests with Vitest

Vitest runs on top of Vite. Because Vite maintains a live module graph of your application to handle bundling and hot-module replacement, Vitest inherits that knowledge for free. It knows exactly which file imports which module.

When you edit `src/lib/auth/token.ts`, Vitest can inspect the module graph and find every file that imports `token.ts`, directly or transitively. If `src/lib/auth/session.ts` imports `token.ts`, and `tests/unit/session.test.ts` imports `session.ts`, Vitest understands that `tests/unit/session.test.ts` is in the blast radius.

Vitest exposes this through two main CLI capabilities: `related` and `--changed`.

### Running tests for specific files

The `related` command takes a list of source files and executes only the test suites that import them:

```bash
npx vitest related src/lib/auth/token.ts --run
```

You can wire this into your local pre-commit hook using `lint-staged`. Instead of running your entire test suite on every commit, you test only what is staged in git:

```json
{
  "lint-staged": {
    "*.{ts,tsx}": [
      "vitest related --run"
    ]
  }
}
```

If a developer touches an isolated formatting utility covered by three tests, only those three tests run. The hook finishes in 300 milliseconds.

### Testing changes against a git branch

When working on a feature branch, you often want to run all tests affected by the commits on your branch compared to `main`. Vitest supports this with the `--changed` flag:

```bash
npx vitest run --changed origin/main
```

Vitest runs git under the hood to find changed files between your working tree and the target branch, maps those files through the Vite module graph, and runs only the relevant suites. It gives you confidence that your branch did not break any direct dependents, without spending minutes running unrelated suites.

## Why browser tests break the module graph

This import-graph trick works cleanly for Vitest because unit and component tests import the source files they test. A unit test contains lines like `import { parseUser } from './schema'`. The dependency is visible to static analysis.

Playwright and end-to-end tests work differently. A Playwright test typically opens a real browser and navigates to a URL:

```typescript
import { test, expect } from '@playwright/test';

test('user can log in and view dashboard', async ({ page }) => {
  await page.goto('/login');
  await page.fill('input[name="email"]', 'user@example.com');
  await page.fill('input[name="password"]', 'secret');
  await page.click('button[type="submit"]');

  await expect(page.locator('h1')).toHaveText('Dashboard');
});
```

Notice what is missing: `login.spec.ts` never imports `src/app/login/page.tsx`, nor does it import the authentication API route handler or the database client. The browser interacts with your server over HTTP.

Because there are no JavaScript import statements connecting the test file to the application files, a static module graph cannot tell you which Playwright specs depend on a changed component. If you change the submit button markup in your React component, a module-tracing tool sees zero tests importing that file.

To scope Playwright tests, you need a different strategy.

## Tagging and targeted execution in Playwright

Playwright provides built-in test tags. You can attach tags to individual tests or whole groups to organize them by feature domain, speed, or criticality:

```typescript
import { test, expect } from '@playwright/test';

test.describe('authentication flow', { tag: ['@auth', '@critical'] }, () => {
  test('redirects to dashboard after valid login', async ({ page }) => {
    // ...
  });

  test('shows error on invalid credentials', { tag: ['@fast'] }, async ({ page }) => {
    // ...
  });
});
```

You can then run only the tests matching a specific tag using the `--grep` flag:

```bash
npx playwright test --grep @auth
```

Or skip slow tests during local development using `--grep-invert`:

```bash
npx playwright test --grep-invert @slow
```

### Mapping changed directories to tags

Because Playwright cannot infer test impact automatically, you can write a lightweight script that maps git changes to tags.

Here is a simple approach in Node that inspects staged files or branch diffs and decides which tags to run:

```javascript
// scripts/run-affected-e2e.mjs
import { execSync } from 'node:child_process';

const diffOutput = execSync('git diff --name-only origin/main...HEAD', {
  encoding: 'utf-8',
});

const changedFiles = diffOutput.trim().split('\n').filter(Boolean);

const tagMap = [
  { pattern: /^src\/features\/auth\//, tag: '@auth' },
  { pattern: /^src\/features\/billing\//, tag: '@billing' },
  { pattern: /^src\/components\/navigation\//, tag: '@navigation' },
];

const tagsToRun = new Set();

for (const file of changedFiles) {
  for (const { pattern, tag } of tagMap) {
    if (pattern.test(file)) {
      tagsToRun.add(tag);
    }
  }
}

if (tagsToRun.size === 0) {
  console.log('No feature-specific E2E tags affected. Running smoke tests.');
  execSync('npx playwright test --grep @smoke', { stdio: 'inherit' });
} else {
  const grepPattern = Array.from(tagsToRun).join('|');
  console.log(`Running E2E tests for tags: ${grepPattern}`);
  execSync(`npx playwright test --grep "${grepPattern}"`, { stdio: 'inherit' });
}
```

This bridge is manual and coarse, but it prevents running a twenty-minute browser suite across three browsers when a developer only updated the billing receipt layout.

## Where static impact analysis breaks down

Scoping test runs to changed files feels like magic until a bug slips through to main. Selective testing makes assumptions, and when those assumptions fail, your test suite gives you false confidence.

Here are the common blind spots:

### 1. Global styles and build configuration

If someone edits `tailwind.config.ts`, `globals.css`, or `tsconfig.json`, the blast radius is the entire application. A CSS class name change can break element visibility or clickability across fifty pages without changing a single TypeScript import. When configuration or base styles change, selective execution must be bypassed in favor of a full run.

### 2. Runtime string identifiers and dynamic routes

Next.js route handlers and server actions often depend on dynamic routing or database records that do not show up as direct file imports. If you refactor a shared query string or an API response structure parsed dynamically, a static dependency graph might not flag the consumer.

### 3. Shared database schemas

If you modify a shared Zod schema or a database migration file, any consumer relying on that schema is theoretically affected. However, if a downstream test relies on hardcoded mock data rather than invoking the schema parser, Vitest might run the test, see it pass against the old mock data, and miss the fact that the live contract is broken.

### 4. Merge skew

Two developers work on separate branches. Developer A deletes an unused helper function in `src/lib/dates.ts`. Developer B imports that same helper in a new feature.

Both run affected tests on their branches. Both pass. When branch A merges to `main`, followed by branch B, the full test suite on `main` breaks immediately because Developer B's code now imports a function that no longer exists. Affected-test checks on isolated branches cannot predict conflicts with other merged branches.

## A tiered strategy for confidence

To get fast feedback without sacrificing safety, I prefer structuring test execution into four distinct layers:

1. **Active file watch mode (Local):** While writing code, Vitest runs in watch mode on the single file or test you are editing. This is sub-second feedback.
2. **Pre-commit hook (Local):** `lint-staged` runs `vitest related --run` on staged files. It takes less than two seconds and prevents committing broken unit logic.
3. **Pull Request CI (Remote):** CI runs `vitest run --changed origin/main` to catch all affected unit and integration tests across the branch. For Playwright, CI runs the affected tag mapping script, plus a mandatory `@smoke` tag that validates core application health on every single PR regardless of what changed.
4. **Merge queue or nightly trunk (Remote):** Before code merges to production, or on a scheduled nightly run on the `main` branch, the full suite runs unconditionally. Every Vitest test runs, and every Playwright test runs across all configured browsers (Chromium, Firefox, WebKit) and viewport sizes.

This separation acknowledges that local development requires speed, PR review requires high confidence, and production deployment requires absolute verification.

## Can we infer end-to-end impact without manual tagging?

Mapping source files to Playwright tags using regex patterns works, but it depends on human discipline. If someone introduces a new directory or forgets to tag a new journey, the script skips tests it should have run.

Can we do better without human maintenance? I wonder whether we could trace network traffic and DOM interactions during full E2E test runs, record an artifact mapping test specs to the server routes and assets they touched, and use that trace to dynamically select Playwright tests on subsequent pull requests. Some tools attempt this, but the complexity of keeping that trace artifact synchronized across parallel branches might end up costing more engineering time than simply running a well-chosen smoke suite.
