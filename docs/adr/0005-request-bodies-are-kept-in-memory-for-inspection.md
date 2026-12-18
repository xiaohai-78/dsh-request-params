# Request bodies are kept in memory for inspection

The request log used to hold only what parameters changed and never the conversation. It now keeps the exact body text each recorded model request handed to `fetch`, so a person can inspect what was sent and compare two requests. Because a body holds the conversation, it is kept in memory only, shares one 32 MiB budget in which the oldest bodies are released first, is masked in the page until explicitly revealed, and is never written to disk or uploaded.

## Considered Options

- **Keep metadata only**: the previous state; the inspection and comparison would be impossible.
- **Write bodies to disk**: conversations would stay on the computer after DSH exits.
- **Keep every body without a limit**: 50 large bodies could hold the process's memory.

## Consequences

- When the budget releases a body, its request record stays and says the body was released.
- The log can show only the text handed to `fetch` and the headers present at that call; headers the runtime adds later are not visible.
- A body over 32 MiB is not parsed at all: parameters do not apply to it, the request goes out as it arrived, and its record says the body was too large to keep.
