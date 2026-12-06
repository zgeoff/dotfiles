---
name: stack-taste
description:
  "The owner's test for choosing a runtime, framework, library or tool in personal projects, with
  the choices that pass it and the ones that fail. Load it before you add a dependency, pick a
  framework or a database layer, or compare tools."
metadata:
  kind: rule-set
---

# Stack taste

## The test

Pick the minimal, well-designed abstraction for the job. Avoid both the broad framework that tries
to please everyone and the raw layer that leaves you to build everything. Check each candidate
against these:

- Pick a library that does one job, in one idiomatic way. When a library offers three ways to do the
  same thing, a codebase ends up using all three, and agents make it worse.
- Prefer types that flow end to end by inference over types you write by hand.
- Prefer zero dependencies, or close to it. Count the runtime cost too: don't spend four times the
  memory for the same result.
- Prefer a design that learned from what earlier tools got wrong, with modern, functional patterns.
- Accept a small library that hasn't published in years. It may be finished. Ask for active
  maintenance only when the library has real surface area, such as a server framework or a database
  layer, because the platform under it keeps moving.
- Use something new when the payoff is clear. Check its API against its current docs, because it
  may be newer than what you know.

## What passes

- Run on Bun, which is fast and lean, and use its built-ins where they're well judged, such as
  `bun:sqlite`.
- Serve with Elysia, and build the API with oRPC. Never hand-roll REST.
- Query SQL with Kysely.
- Build the frontend with TanStack Start and TanStack Query.
- Match with ts-pattern, and assert with tiny-invariant.
- Adopt TypeScript 7 and tsgo eagerly, release candidates included. Don't propose a safe holdback.

## What fails

- Avoid Next.js, Remix and React Router's framework mode. Each tries to please everyone, with
  several rendering modes, caching layers and a blurry line between server and client.
- Avoid TypeORM and Drizzle. Each offers several ways to query, and none of them is good.
- Use a raw database driver only for low-level work. Anywhere else, it leaves you to build what
  Kysely already does well.

## In personal projects

- Pick interesting over safe. Experimental APIs are welcome.
