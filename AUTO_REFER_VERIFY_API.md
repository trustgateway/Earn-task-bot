# Auto Refer Verify API contract

Auto Refer tasks use the configured target service as the source of truth. The bot does **not** infer completion from a user-supplied referral link, from owner-linked Telegram sessions, or from keyword text submitted in chat. When a user taps **Verify**, the user chooses their Main ID or one linked Connect More ID, and this bot makes one authenticated HTTPS request for that selected Telegram ID to the task's configured endpoint. Each Telegram ID is verified and tracked independently; successful rewards for linked IDs are credited to the Main ID wallet.

## Request

- Method: `POST`
- Content type: `application/json`
- URL: task-specific, public HTTPS endpoint configured in Manage Tasks
- Authentication: `Authorization: Bearer <task token>`; use a 16–512 character bearer token (RFC-style bearer-token characters only). The token is encrypted at rest by this bot and is not returned to the UI
- Time limit: 10 seconds; redirects are not followed

Example JSON body:

```json
{
  "contractVersion": 1,
  "taskId": "T1234567890",
  "title": "Join and refer",
  "targetBot": "target_bot",
  "keywords": ["joined", "verified"],
  "taskLink": "https://t.me/target_bot?start=campaign",
  "telegramUserId": "123456789",
  "telegramUsername": "example_user"
}
```

The bot also sends an `X-Idempotency-Key` header, stable for a given task and selected Telegram ID (including linked IDs). Treat repeat requests for that task/ID pair as the same verification attempt.

## Response

Return HTTP `200` with JSON and a boolean `verified` field:

```json
{ "verified": true }
```

`verified: true` credits the configured task reward to the Main ID wallet and marks the selected Telegram ID complete. If the selected ID is a linked Connect More ID, the Main ID remains the reward recipient. Return `{ "verified": false }` when that Telegram ID has not completed the required action yet; the user can select that ID and tap Verify again later. Only the exact boolean `true` is accepted. Non-2xx responses, timeouts, malformed JSON, and network errors do not award a reward and are presented as a temporary verification-service failure.

The target service must independently confirm that the submitted Telegram user ID completed the task (for example, against its own bot's referral/join records). It should not trust the username alone or return `verified: true` based only on the request contents. Repeated verification requests should be safe and must not create duplicate referrals or side effects.

## Setup

1. Make the endpoint publicly reachable over HTTPS and ensure it resolves only to public IP addresses.
2. Configure the endpoint URL and a unique bearer token in the Auto Refer task's edit screen.
3. Configure the target service to validate that token and implement the request/response contract above.
4. Run an end-to-end test with a test user before activating the task.

The endpoint URL and token are task-specific. The existing owner-linked MTProto accounts are not used as proof of a task user's activity.
