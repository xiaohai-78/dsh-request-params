# Requirements

What Request Parameters must do, and how each part was verified. This is the one place the requirements live: a feature's spec under `.scratch/<feature>/` is folded in here when the feature is done. Terms follow [GLOSSARY.md](../GLOSSARY.md); the reasons behind the design are in [docs/adr/](adr/).

## Who it is for

People who send DSH's model requests through a gateway: OpenRouter, a company relay, or a self-hosted vLLM. Gateways accept fields DSH does not send, such as OpenRouter's provider routing, fallback models, a reasoning budget, or a session id for cache affinity. Without this plugin, adding them means changing code.

## Goals

- Add, replace, or remove body fields and headers on the requests of a chosen channel, from a page.
- Show what a request will carry before anything is sent, and what the gateway answered afterwards.
- Offer first the kinds of parameter a channel's protocol reads.
- Inspect the sent body of a recorded request and the request headers the plugin saw, and compare the bodies of two requests.

## Out of scope

- Changing where a request goes, forwarding it, or acting as a proxy.

## Constraints

- A protocol only decides which kinds are offered first and how sure the catalog hints are; parameters are always sent as written.
- Kinds a channel's protocol does not read are folded under Other kinds, never hidden.
- OpenRouter catalog hints say where they come from: they count as facts only for openrouter.ai and as a reference for any other gateway.
- Credential headers (`Authorization`, `x-api-key`, `Cookie`, and the like) can never be changed; core fields (`messages`, `model`, and the like) cannot be changed unless a custom parameter allows it.
- Parameters are stored on the computer only; request bodies live in memory only, under one total budget, are never written to disk or uploaded, and are removed by clearing the request log or restarting.
- The page shows only what the plugin saw: the text handed to `fetch` and the headers present at that call, not headers the runtime adds later.
- The plugin makes two external requests of its own: OpenRouter's public catalog and the update check. Reading channels calls DSH's `llm.listModels`; a channel's adapter may make its own model-listing request with that channel's credentials, which DSH may cache.
- The page follows DSH's language and has every text in Chinese and English.
- The page can check for a newer release and upgrade the plugin.
- When the page fails to draw, it shows the error text and Reload, never an empty panel.
- It works on Windows, macOS, and Linux, on Node `^22.19.0 || >=24`.
- The README and market text claim only what was verified.

## Features

### Parameters per channel

**Acceptance criteria**

- The page lists the channels DSH is configured with and the address each one sends to.
- A parameter added to a channel applies to that channel's requests; parameters for any other address name their own host, model, and path under Other addresses.
- Parameters apply just before a request leaves DSH, on the official DeepSeek channel and on `llm-pi-ai`'s OpenAI-compatible and Anthropic-compatible channels ([ADR 0002](adr/0002-parameters-are-applied-by-wrapping-fetch.md)).

**Verified**

- On real DSH processes with a local mock model server, all three kinds of channel received the parameters added to their channel, as seen in the requests that went out.

### What a channel reads

**Acceptance criteria**

- Each channel shows its protocol: the request format it reads and the extra fields it reads on top, worked out from DSH's settings and the address.
- A protocol can be set by hand per address and set back to automatic ([ADR 0001](adr/0001-protocols-belong-to-addresses.md)).
- The kinds the protocol reads come first, most specific first; the rest are under Other kinds, each marked with what it needs.

**Verified**

- OpenRouter fields ticked for an OpenAI-compatible relay made provider routing available on that channel, and the relay received it in its requests.

### Kinds of parameter

**Acceptance criteria**

- Provider routing, reasoning effort, sampling extras, session stickiness, app attribution, remove fields, and custom fields and headers each add the fields and headers listed for them in the README.
- Values can use `{{model}}`, `{{session}}`, and `{{env:NAME}}`; values from environment variables are never shown outside the request log, and inside it are masked by default and shown only after an explicit reveal.
- Parameters apply from top to bottom, and a later one sees what an earlier one changed.

**Verified**

- Parameters added per channel were seen in the requests the mock model server received.

### Provider routing

**Acceptance criteria**

- Providers are picked from a search, where those that serve the previewed model come first with price and uptime.
- A provider that does not serve the previewed model is flagged; on openrouter.ai, a list that would fail with "No endpoints found" is called out before saving.
- On any other gateway these hints are marked as a reference, and any provider name can be typed.

**Verified**

- The provider search and the not-serving flag worked against OpenRouter's public catalog, with no request sent to OpenRouter.

### Preview and dry run

**Acceptance criteria**

- Added when sending shows, as JSON, what a channel's parameters add to a request for a chosen model, unsaved edits included, without sending anything.
- The Try it page takes a URL, a JSON object body, and an optional session ID. It applies the saved parameters, or the unsaved edits when asked, and shows the matched parameters, the body before and after, and the header changes. Nothing is sent; the sample stays in the browser tab.

**Verified**

- The preview was checked end to end against a real DSH process.
- Host tests cover the dry run: environment values appear as `<env:NAME>`, the sample is not changed, a non-model endpoint is reported, unsaved configuration is used, and an invalid URL or sample body is refused.
- A rendered-page smoke check opened **Try it** and ran the default sample; the result showed the request body after the parameters.

### Request log

**Acceptance criteria**

- Each channel shows its recent requests with the status and what was added, and when the gateway refused, the start of what it said.
- The request log lists the POST requests the plugin recognizes as model calls (a JSON object body at a model endpoint, or a path a parameter names), at most the last 50, in memory only.
- The log keeps the **sent body** of each recorded request: the exact body text handed to `fetch` after the parameters were applied, with its whitespace as it was. It is never reformatted, reordered, or shortened for display.
- All kept bodies share one 32 MiB total budget. When a new body would exceed it, the oldest bodies are released first: their request records stay and say the body was released. Clearing the log or restarting removes them; bodies are never written to disk or uploaded ([ADR 0005](adr/0005-request-bodies-are-kept-in-memory-for-inspection.md)).
- Every recognized model request with a JSON object body up to 32 MiB is recorded, whether or not a parameter matched it. A body over 32 MiB is not parsed or changed: it is sent as it arrived, its record has no model, and it says the body was too large to keep.
- Bodies are not part of the repeated reading of the log; one is read by its record when it is asked for.
- The request log lists endpoints that belong to no channel, with their request count and models. **Add parameters** starts a parameter for that host, and for its model when only one was seen.

**Verified**

- Interceptor tests send requests through a mock `fetch` and check that the body kept for a record is exactly the text handed to it, that a body no rule matches is kept, that the body budget releases the oldest bodies while their records stay, that an over-limit body is recorded without a body and sent unchanged, and that clearing the log or a record falling out drops its body. Host tests read a body by id through the route and get `no-body` after the log is cleared.
- The outside-channel list is built from the endpoints the interceptor has seen; the **Add parameters** button starts a parameter for that host (and one model when only one was seen). This path has not yet been checked in an automated test.

### Request body and request headers

**Acceptance criteria**

- A request whose body is kept has a **View sent body** button in its expanded record. It opens a full-screen dialog with the request's number, time, model, and request protocol.
- The dialog opens on a **Formatted JSON** view: indented JSON, with a fold button on every object and array, and **Collapse all** / **Expand all** buttons. A **Raw text** tab shows the exact sent text with its whitespace. A body that is not JSON is shown as raw text and says so.
- The viewer offers **Copy raw text** and **Copy formatted JSON**; the formatted copy is the indented JSON. A wrap switch works on either view; lines scroll sideways until it is on. There is no file download.
- **Request headers (N)** is a folded section inside the expanded record, folded at the start every time the record is opened. It lists every header the plugin saw for that request, marks the ones parameters added or replaced, and says that headers the runtime adds after the call are not included.
- Credential request headers, and values from environment variables in a kept body, are masked by default and shown only after an explicit reveal for that view. Copying always copies the real text (raw or formatted) and warns before copying while values are still masked.
- When a body is not kept, the button is disabled and says why: released under the budget, too large to keep, or no body was kept. No empty body is shown instead.

**Verified**

- Interceptor tests check the kept header list against the headers the plugin saw, that a header a parameter set is marked, and that credential headers and environment values are marked secret. Client tests cover masking environment values, including JSON-escaped ones, and leaving values too short to tell apart alone.
- A rendered-page smoke check opened the formatted JSON view, folded a node, used Collapse all and Expand all, switched to Raw text, and found both copy buttons.

### Request protocol

**Acceptance criteria**

- Every request record shows the protocol it was read with: its channel's request format and extensions; when no channel matches, the format its path names (…/messages → Anthropic, …/chat/completions or …/responses → OpenAI); otherwise unknown.
- The protocol appears in the record, in its body dialog, and beside both requests in a comparison.

**Verified**

- Client tests cover the path-to-format rule.
- A rendered-page smoke check showed the protocol in the request record and beside both requests in a comparison.

### Comparing request bodies

**Acceptance criteria**

- Every request record in the request log and in a channel's recent requests has a checkbox; at most two can be selected. The choice is shared across channels and views, survives the log being read again, and is cleared by clearing the log, a chosen record falling out of the last 50, clearing the check, or reloading the page. The page shows "n of 2 selected", and Compare is enabled at two.
- Compare opens a full-screen dialog with both requests' details and a swap for A and B. The older request is A and the newer one B. Only the bodies are compared.
- The dialog opens on **Formatted comparison**: both JSON bodies are indented and compared line by line, with added and removed lines marked. When the formatted text has too many lines to compare, the page says so instead of shortening it.
- On the **Field differences** tab a JSON body is compared by JSON path: fields added, removed, or changed, with the A and B values next to each other; unchanged fields are folded away. Array items are aligned as a sequence, so inserting an item shows as an addition and does not change every later item. A body that is not JSON falls back to a line diff. **Sent text A** and **Sent text B** tabs show the exact texts.
- When the JSON content is the same but the sent texts differ in whitespace or key order, the page says "JSON content is the same, but the sent text differs". When both are the same, it says "No difference".
- Values stay masked until the reveal is turned on, but the comparison is worked out from the real text. Copying copies the real text.
- The whole difference is worked out and never silently shortened. At first at most 200 changed items are drawn, with how many are left and a button to show them; long values are folded to a preview and can be opened in full.
- When A or B has no kept body, the comparison still opens and names that side and the reason. A missing body is never shown as empty or treated as the same.

**Verified**

- Client tests cover JSON path differences (added, removed, changed), object key order being ignored, array items aligned as a sequence (inserting an item is one addition, not a change to every later item), JSON-equal bodies with different text, and the path-to-format rule.
- A rendered-page smoke check opened the formatted comparison and saw an added line marked.

### Safety

**Acceptance criteria**

- Protected fields and headers cannot be set or removed; a parameter with a problem does not apply, and the page says what is wrong.
- When applying a parameter fails, the request is sent unchanged and the log says why.

**Verified**

- The rule engine and `fetch` wrapper tests cover protected fields, chain safety, and requests sent unchanged after an error.

### Everyday use

**Acceptance criteria**

- One switch pauses every parameter.
- Unsaved edits survive leaving the page, and Ctrl/⌘ + S saves.
- Deleting a parameter can be undone.
- A rules file changed elsewhere is detected instead of overwritten.
- Parameters export to and import from JSON.
- The page works in light and dark themes, down to phone width.

**Verified**

- Saving, pausing, undo, import and export, and a rules file changed elsewhere were checked end to end, in light, dark, narrow, and phone layouts.

### Updating the plugin

**Acceptance criteria**

- The page says when a newer release is out and installs it through DSH's plugin manager after the user confirms ([ADR 0003](adr/0003-plugin-updates-itself-through-dsh-plugin-manager.md)).
- The automatic check can be turned off; a development install is never checked.
- After an upgrade, the new version says it is running.
- An answer from DSH's plugin manager that cannot be read ends the upgrade as failed, and DSH keeps running.

**Verified**

- On dsh 0.2.1-rc.2 against the real npm registry, a copy labelled 0.0.9 found 0.1.0, **Upgrade…** installed it through DSH's installer, the profile then depended on the 0.1.0 tarball, and the new version took over without a restart.
- Installing the same release again reported it as installed and waiting for a restart.
- The tests answer an install with nothing: the upgrade is reported as failed, and no rejection is left for DSH to end the process on.

### When the page fails

**Acceptance criteria**

- When the page throws while drawing, it shows the error text and a Reload button that loads the page again.

**Verified**

- No automated or recorded manual check covers this path yet. The page is guarded by an error boundary that shows the error text and the **Reload** button and remounts the page.
