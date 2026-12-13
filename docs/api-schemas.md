# API schemas: zod for what the API accepts and answers (#218)

(Implemented.)

## Why

- **Values aren't validated.** The hand-written validators in
  `src/services/endpoints.ts` check keys, and some types, but not ranges:
  `{"progress": 7}` is stored, a queue `position` of `1.5` or `-3` reaches the
  Durable Object, and a transcript `model` of any length goes into a row. Each
  validator is written out by hand, so the checks vary from route to route.
- **The wire shapes are spelled out in classes.** `ClientFeed`,
  `ClientFeedItemPreview` and the rest in `models.ts` declare `Date` fields
  that go out as ISO strings. Hono's `JSONParsed` makes the derived frontend
  types right, but nothing states the wire format itself, and nothing checks
  that a response matches it.

`src/types.ts` already derives the frontend's types from `AppType`
(`InferResponseType`/`InferRequestType`), so the type drift the issue
describes is mostly gone. What's left: value validation, and one stated
wire format per entity.

## Design

### Schemas (`src/lib/schemas/`)

Shared by both tsconfigs, like the rest of `src/lib/`. **The app imports them
as types only**, so zod stays out of the browser bundle.

- `requests.ts`: every request body and query string.
  - PATCH bodies are `z.strictObject` (an unknown key is an error, as today).
  - POST bodies are `z.object`, which drops unknown keys. A push subscription
    in particular is the browser's `PushSubscription.toJSON()`, which carries
    `expirationTime`.
  - Values have ranges:
    - `progress` is a finite number from 0 to 1;
    - a queue `position` is a whole number, 0 or more;
    - category names are non-empty, at most 100 characters, without commas;
    - `alias` is at most 200 characters;
    - a transcript `model`/`language` is at most 100 characters;
    - push fields are at most 2048 characters;
    - `limit`s are bounded.
  - Error messages are written into the schemas, in the wording the API uses
    today ("url is required", "progress must be a number from 0 to 1").
- `filter.ts`: the stream filter (`ItemFilter`), versioned. It replaces the
  hand-written `parseItemFilter` body. `parseItemFilter` keeps its signature
  (`{ok, filter} | {ok: false, error}`) for `crud.ts`, which re-parses stored
  filters. `src/lib/streams.ts` takes the `ItemFilter` type from it with
  `import type`, so the app's runtime imports of `streams.ts` (`matchesFilter`,
  `BUILTIN_STREAMS`) don't pull in zod.
- `responses.ts`: the wire shape of each entity. Dates are ISO strings;
  `Feed`, `FeedItemPreview`, `FeedItem`, `Transcript`, `TranscriptFull`,
  `Notification` and `Stream` are strict objects.

### Validators (`src/services/validation.ts`)

- `jsonBody(schema, {entity})`: `@hono/zod-validator` with a hook that turns a
  failure into the usual `apiError` body. `jsonBody` takes the client's input
  type from `z.input`, so a field with a default stays optional for the client.
- `queryParams(schema)`: Hono's own `validator('query')`, typed by
  `z.output`, because `zValidator` would type every query value as a string
  for the RPC client, which today passes numbers and booleans (hc stringifies
  them). Query schemas take strings and coerce them (`z.coerce.number()`,
  `'true'`/`'false'`); a repeated parameter counts by its first value, as now.
- Statuses, one rule for every route:
  - not JSON → 400 "Invalid JSON in request body" (as now, from `onError`);
  - a body that isn't an object → 400 "Request body must be a JSON object"
    (a request without a JSON body counts as `{}`, so a POST that needs
    fields answers 422 for the first missing one);
  - an unknown key in a PATCH → 422 "Cannot update the `<entity>` field: `<key>`";
  - any other problem with a body → 422 with the first issue's message;
  - a query parameter that doesn't validate → 400.

  This changes a few statuses from 400 to 422: a missing `url`, `feedItemId`,
  `position` or push subscription field, and a push endpoint that isn't a
  known push service's (that check moved into the schema). The app shows the
  message and never checks the status.

  Values that used to be coerced are now rejected: `finished: 1`,
  `notify_enabled: 'yes'`, `alias: 5`, `progress` outside 0–1, a queue
  `position` that isn't a whole number. The app has always sent the proper
  types.

### Responses

- The `Client*` classes in `models.ts` become mapping functions typed against
  the response schemas: `toClientFeed(feed): Feed`, `toClientItemPreview`,
  `toClientItem`, `toClientTranscript`, `toClientTranscriptFull`. They write
  dates with `toISOString()` themselves rather than relying on `Date#toJSON`.
  `ClientNotification` and `ClientStream` become the schema types.
- `src/types.ts` keeps deriving from `AppType`. That checks what the handlers
  actually return, and with the mappers typed by the schemas it equals
  `z.infer` of them, so re-exporting `z.infer` would add nothing. The one
  exception is `ClientLogEvent`, which takes the schema's input type: the
  endpoint accepts anything and keeps the events it can read, so its derived
  input type is `unknown`.
- A Worker test runs a real response from every JSON endpoint through its
  response schema (strict), so a field added to a mapper but not to the
  schema, or the reverse, fails a test.

### Not in scope

- The Raw → Server layers (D1 rows and the entity classes) stay as they are.
  An ORM was ruled out in the issue.
- Validating responses at runtime in the app.
