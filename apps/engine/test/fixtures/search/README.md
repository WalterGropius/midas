Not recordings. No API key was available when these were made (2026-12-29).

- `gemini-grounded.json`: the response shape from Google's "Grounding with Google
  Search" page for `generateContent` (redirect `uri`, `title` = site name), with
  an invented story and a supervisor answer in this repository's schema.
- `gateway-perplexity.json`: a Vercel AI Gateway chat completion as its web-search
  page describes it: the answer, the cost and a count of searches, no results.
  The shape of `gatewayToolCalls` is not documented; the object here is a guess.
- `gateway-annotations.json`: the same with the `url_citation` annotations of
  the OpenAI chat API, which the gateway does not return today.

Replace them with recorded responses once a key exists.
