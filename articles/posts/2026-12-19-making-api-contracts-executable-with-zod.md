---
title: "Making API Contracts Executable with Zod"
description: "TypeScript types disappear at runtime. Here is how using Zod at network and database boundaries catches schema drift before it corrupts state."
date: 2026-12-19
category: development
tags: TypeScript, Zod, Web Development, API Design
slug: making-api-contracts-executable-with-zod
generated: gemini-3.8-flash
---

TypeScript gives us a comfortable feeling of safety, but that safety stops at the network edge. When we write `const data = (await res.json()) as UserProfile`, we are not checking anything; we are simply telling the compiler to look the other way. If the API returns a string instead of an integer, or renames a key from `user_id` to `id`, TypeScript will not complain until something crashes in the user's browser.

## The illusion of compile-time safety

The problem is that TypeScript exists only during development and compilation. Once the code is compiled to JavaScript, types vanish. The runtime has no memory of the interfaces you wrote.

When you use type assertions on external data, you create a silent contract based on hope. Consider this common pattern:

```typescript
interface User {
  id: string;
  name: string;
  email: string;
  roles: string[];
}

async function fetchUser(userId: string): Promise<User> {
  const response = await fetch(`/api/users/${userId}`);
  const data = (await response.json()) as User;
  return data;
}
```

The code compiles without errors. Your editor shows clean autocompletion for `data.roles.map(...)`. But what happens if the backend changes `roles` to an array of objects like `[{ id: 1, name: 'admin' }]`? Or what happens if an unauthenticated user gets `{ error: 'Unauthorized' }` with a 200 status code?

The cast tells the compiler that `data` is definitely a `User`. The function returns without warning, and the data moves into the component tree. A few renders later, a UI component calls `roles.includes('admin')`, throwing a runtime error: `roles.includes is not a function`.

The stack trace points to your UI component, but the UI component is innocent. The bug actually happened when data entered the system unverified.

## Writing schemas as the single source of truth

Instead of writing static interfaces and casting untrusted data into them, we can write executable schemas using Zod. A schema is an actual JavaScript object that exists at runtime, capable of inspecting unknown data and verifying its structure.

From that runtime schema, Zod can infer the static TypeScript type automatically:

```typescript
import { z } from 'zod';

export const UserSchema = z.object({
  id: z.string().uuid(),
  name: z.string().min(1),
  email: z.string().email(),
  roles: z.array(z.string()),
});

export type User = z.infer<typeof UserSchema>;
```

Here, `UserSchema` is code that runs in the browser or on the server. `User` is the static type extracted from it. You write the shape once, and the type definition stays in sync with the validation logic by construction.

If the backend changes its payload, the schema fails right at the boundary. The bad data never makes it into your application state.

## Parsing at the edge: fetch and route handlers

To use an executable contract, you parse data the moment it enters the program. Zod provides two main methods for this: `.parse()`, which throws an error when validation fails, and `.safeParse()`, which returns a result object.

I prefer `.safeParse()` at network boundaries because network errors and schema mismatches should be handled as normal control flow, not unhandled exceptions.

```typescript
type FetchResult<T> = 
  | { success: true; data: T }
  | { success: false; error: string };

async function fetchUserSafe(userId: string): Promise<FetchResult<User>> {
  try {
    const response = await fetch(`/api/users/${userId}`);
    if (!response.ok) {
      return { success: false, error: `HTTP ${response.status}` };
    }

    const json: unknown = await response.json();
    const result = UserSchema.safeParse(json);

    if (!result.success) {
      // The schema failed: log the exact fields that mismatched
      console.error('Schema mismatch:', result.error.flatten());
      return { success: false, error: 'Received invalid user payload' };
    }

    return { success: true, data: result.data };
  } catch (err) {
    return { success: false, error: 'Network request failed' };
  }
}
```

Notice that `json` is typed as `unknown`. This forces you to validate the shape before you can access any properties. Once `result.success` is true, `result.data` is strongly typed as `User`.

The same principle applies on the server when receiving requests. In Next.js route handlers or server actions, validating `request.json()` or form data prevents malformed or malicious inputs from reaching your database queries:

```typescript
import { NextResponse } from 'next/server';

const CreatePostSchema = z.object({
  title: z.string().min(5).max(100),
  content: z.string().min(10),
  tags: z.array(z.string()).default([]),
});

export async function POST(request: Request) {
  const body: unknown = await request.json();
  const parsed = CreatePostSchema.safeParse(body);

  if (!parsed.success) {
    return NextResponse.json(
      { errors: parsed.error.flatten().fieldErrors },
      { status: 400 }
    );
  }

  // parsed.data is verified and safe to use
  const { title, content, tags } = parsed.data;
  return NextResponse.json({ ok: true, post: { title, content, tags } });
}
```

## Where AI-assisted workflows expose schema drift

Validating at the boundaries becomes even more critical when code is generated quickly. In my team, I lead four developers who each work with an AI coding agent on a shared Next.js codebase. We rely on TypeScript, Zod, Vitest, and Playwright to keep the repository stable.

AI agents are very good at writing TypeScript that compiles, but they frequently make subtle assumptions about payloads. One agent might generate a client call assuming an endpoint returns `{ items: [...] }`, while another agent implements the endpoint returning `{ data: { items: [...] } }`. If both agents use type assertions (`as ResponseType`), the code passes compilation without a single diagnostic error.

When you run end-to-end tests or integration tests, everything falls apart. By putting Zod schemas at the API boundary, the mismatch is caught immediately. In our Vitest suites, tests that pass fixture data through the schemas flag the discrepancy before any code reaches production. The contract is executable, so the agents cannot negotiate it away with a cast.

## Coercion and normalization where data lands

External systems rarely send data in the exact types we want in our domain logic. A database might return integer timestamps, a REST API might return ISO date strings, and HTML forms always submit values as strings, even for numbers and checkboxes.

If you type an interface with `createdAt: Date`, but your fetch returns `"2024-03-30T10:00:00Z"`, TypeScript will let you write `user.createdAt.getFullYear()`. At runtime, that call throws an error because the value is a string, not a `Date` instance.

Zod solves this by allowing transformations and coercions right at the boundary:

```typescript
export const EventSchema = z.object({
  id: z.string(),
  name: z.string(),
  // Parses an ISO string or timestamp into a real Date object
  createdAt: z.coerce.date(),
  // Coerces string input from URL search params into a number
  attendeeCount: z.coerce.number().int().nonnegative(),
  // Normalizes an optional array to an empty array
  categories: z.array(z.string()).nullish().transform((val) => val ?? []),
});

export type Event = z.infer<typeof EventSchema>;
```

Now, once data clears the boundary, the rest of the application can safely rely on the static types. `createdAt` is genuinely an instance of `Date`. `categories` is guaranteed to be an array, not `null` or `undefined`. The boundary does the dirty work of sanitization and type alignment so the core logic stays clean.

## The boundary rule: where not to parse

It is tempting to put Zod schemas around every function in your codebase, but that is a mistake. Parsing carries a runtime performance cost. Building schema objects and parsing records takes CPU cycles, especially on large arrays.

Use Zod strictly at trust boundaries:
- Incoming HTTP requests and webhook payloads
- Responses from external APIs and third-party services
- Form submissions and URL search parameters
- Environment variables (`process.env`) read at startup
- Reads from browser storage (`localStorage` or IndexedDB)

Once untrusted data is parsed and converted into a validated type, internal functions should use regular TypeScript parameters. Your domain functions, utility modules, and UI helpers can rely on standard static checking:

```typescript
// Do not do this inside pure business logic:
function calculateDiscount(user: unknown) {
  const validUser = UserSchema.parse(user); // Unnecessary overhead
  return validUser.roles.includes('vip') ? 0.2 : 0;
}

// Do this instead:
function calculateDiscount(user: User): number {
  return user.roles.includes('vip') ? 0.2 : 0;
}
```

The boundary checks the shape once. Everything inside the boundary trusts the compiler.

## How should we share schemas across repository borders?

Executable contracts work best when both sides of an API share the exact same schema definition. In a full-stack Next.js application or a monorepo, sharing schemas between server actions, route handlers, and client components is straightforward.

The question becomes harder when the client and server live in separate repositories or are built with different stacks. Does it make sense to maintain Zod schemas in a dedicated package published to a private registry? Or is it better to treat OpenAPI specifications as the single source of truth and generate Zod schemas automatically during build steps? I am still testing the tradeoffs between manual schema sharing and code-generated validators when teams scale beyond a single repo.
