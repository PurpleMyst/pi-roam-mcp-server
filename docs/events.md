# Session events

An MCP client can follow the **main conversation of any readable session**, including one another person started. This is the MCP Events webhook extension. A client with tools but no extension can poll `roam.conversation.read` with a cursor instead.

## Subscribe

1. Pick a session ID with `roam.session.list`. Call `events/list` for the event definition and its input and payload schemas.
2. Send `events/subscribe` with the parameters below. Replace the ID, URL and secret. The client must operate a reachable HTTPS callback on port 443 and generate a fresh `whsec_` secret with 24–64 random bytes encoded in standard Base64.
3. Once subscribed, read the session immediately. Subscribe before sending work when possible. A new subscription does not replay earlier history.

```json
{
  "name": "roam.session.updated",
  "arguments": {
    "session": "SESSION_ID",
    "reasons": ["message", "answer", "idle", "attention", "failed"]
  },
  "delivery": {
    "mode": "webhook",
    "url": "https://your-public-host.example/mcp/events",
    "secret": "whsec_REPLACE_WITH_BASE64_KEY"
  },
  "ttlMs": 3600000
}
```

Omit `reasons` to include all changes. The filter also accepts `working` and `stopped`. `attention` is for actionable request cards observed in the session. A request can settle before it is observed.

## Receive

The server posts a signed verification challenge. Verify [Standard Webhooks](https://www.standardwebhooks.com/) signatures on the **raw request body**, check timestamp freshness, and echo the supplied `challenge` field as JSON with a 2xx response. Use a standard verifier with the `webhook-id`, `webhook-timestamp` and `webhook-signature` headers. The subscription ID is in `X-MCP-Subscription-Id`. Redirects, IP literals and private DNS answers are rejected.

Example notification:

```json
{
  "eventId": "evt_EXAMPLE",
  "name": "roam.session.updated",
  "timestamp": "2026-01-01T10:15:00.000Z",
  "data": {
    "session": "SESSION_ID",
    "reason": "message",
    "actor": "PERSON_ID",
    "conversation": "1",
    "entry": "42"
  },
  "cursor": null
}
```

Verify and deduplicate by `eventId`. Store the notification before acknowledging. The optional `actor`, `conversation` and `entry` are identifiers, not message content. Ignore your own echoes. For context, call `roam.conversation.read` with the **transcript** cursor and `roam.request.list` for pending decisions. The **event** cursor is always null.

## Delivery and renewal

- Subscription polling (about once per second) can wake a worker, resume pending work and keep it alive past its idle timeout until the subscription ends. Unsubscribe when done. A poll can catch up through five 20-entry pages, pausing for retries and queued delivery. Brief transitions can be missed.
- Up to 32 subscriptions and four pending handshakes per person (64 and eight per Pi). Renewals don’t need a new active slot. `events/*` shares the person’s tool-call budget; a rate-limit refusal (`-32000`) starts nothing. Unsubscribing during verification reports `cancelled`, not a timeout.
- Each subscription has a bounded persistent queue. Temporary failures get up to three retries. Delivery is not exactly once. Reconcile from the transcript after a gap. A request card awaiting native acknowledgement gets up to eight further polls; use `roam.request.list` for current decisions.
- Renew the same subscription before `refreshBefore` (maximum lifetime 24 hours). Keep the same person, callback URL, session and reason set. Refresh preserves the cursor; after a secret change both keys sign for up to five minutes.
- Call `events/unsubscribe` with the same name, arguments, delivery mode and URL. No secret is needed for removal. Lost Read, alias revocation, expiry or HTTP 410 also stops future delivery. Already dispatched data cannot be recalled.
- Verification can be reused for ten minutes for one person, URL and secret. Delivery still checks DNS; a mixed public/private or blocked answer ends the watch. At startup a malformed stored subscription is removed with a generic warning. Reconcile and resubscribe. Unsafe file permissions, lock failures or an incompatible database still prevent opening the server.
