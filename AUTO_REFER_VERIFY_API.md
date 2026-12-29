# Auto Refer forwarded-message verification

Auto Refer tasks use a Telegram group/channel inbox instead of an external verification URL or bearer token. Each task has its own inbox chat ID. The bot reads only forwarded messages received in that task's configured inbox and checks the forwarded source, optional task keywords, and the Telegram IDs in the result.

## Task setup

1. Create a Telegram group/channel for this task. Use a different group/channel for every Auto Refer task.
2. Add this bot to that group/channel and make it an administrator so it can receive the forwarded messages.
3. In Manage Tasks → Auto Refer Verify, set the target bot username, optional keywords, and the numeric verification inbox chat ID (for example, `-1001234567890`).
4. Have each participant tap **Verify**, choose Main ID or a linked Connect More ID, complete the action with that Telegram account, then forward the original result message from the target bot into this task's inbox.

The bot accepts a proof only when the forwarded source username matches the configured target bot and, when keywords are configured, the message contains at least one configured keyword. The forwarded message must include the Telegram ID selected in the pending verification request. Requests expire after 24 hours.

## ID linking and rewards

- IDs are resolved through the persistent Connect More ID links in MongoDB; IDs are not held in process-local maps.
- Each Telegram ID can complete a given task only once. The completion record and pending verification attempt are persisted so a bot restart does not reset the verification state.
- A successful proof credits the task reward to the linked account's Main ID wallet, records the verified Telegram ID in the task submission history, and logs the balance change.
- A text message, copied text, or forward from a different source bot is not accepted as proof.

## Telegram requirements

- The bot must be an administrator in the configured group/channel to receive the inbox updates reliably.
- Users or an authorized operator need to forward the target bot's original result message to the assigned inbox. A copied/retyped message is not sufficient because its forward-origin metadata is missing.
- Each chat ID should be assigned to only one Auto Refer task. The task editor rejects an inbox already assigned elsewhere.
