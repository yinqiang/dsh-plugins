# WeCom approval buttons — short design

Date: 2026-12-15

## Intent

When DSH asks for tool-call approval in a Session bound to a WeCom chat, show real
buttons in that chat so the user can decide there instead of in the Web GUI.

## Current state

- `lib/bridge.js` only turns `approval/asked` session events into plain-text notices.
- DSH exposes `approval/request` as a waterfall event: a listener may claim the
  request by returning `allowed-once` / `rejected` / `cancelled`; otherwise it
  calls `next()` and the GUI answerer stays in charge.
- WeCom long connections support `button_interaction` template cards and
  `event.template_card_event` callbacks carrying `event_key` and `task_id`, plus
  `aibot_respond_update_msg` to replace the card within 5 seconds.

## Goals

- Send an interactive card only for approvals belonging to a WeCom-bound Session.
- “Allow once” maps to `allowed-once`; “Reject” maps to `rejected`.
- Update the clicked card to show the decision; ignore stale/foreign clicks.
- Fall back to the normal GUI answerer when the bridge cannot ask (send fails,
  no binding, timeout) so approvals never hang because of the plugin.

## Non-goals

- No changes to DSH's own approval UI or policies.
- No general IM adapter rewrite; this stays inside the bespoke long-connection bridge.
- No auto-approve or persistent permissions.

## Approach

1. Register `ctx.on('approval/request', ...)` in the plugin effect. For a request
   whose `req.agent.id` is not in `BindingStore`, call `next()` immediately.
2. Allocate a random `task_id`, create a pending promise with a TTL timer (default
   5 minutes, config `approvalTimeoutMs`), and proactively send a
   `button_interaction` card to the bound chat via `aibot_send_msg`.
   Card: title `DSH 审批请求`, truncated tool name + reason, buttons
   `允许一次` / `拒绝` with keys `approve:<taskId>` / `reject:<taskId>`.
3. Route `event.template_card_event` from `lib/wecom.js` to the bridge. The bridge
   checks task id, chat key and (when known) user id against the pending entry;
   invalid clicks are ignored. A valid click settles the promise and calls
   `aibot_respond_update_msg` with a `text_notice` card showing `已允许` / `已拒绝`.
4. Timeout, abort signal, or send failure settles/delegates safely: timeout calls
   `next()` so the GUI can still answer; abort returns `cancelled`; send failure
   calls `next()` and logs.

## Constraints

- Card text is byte-truncated to stay inside WeCom limits.
- Card updates must use the click frame's `req_id` and happen promptly.
- One pending approval per `task_id`; stale entries are deleted.
- Only the chat/user bound to the Session may answer.

## Files

- `lib/wecom.js`: template-card send/update helpers; route card events.
- `lib/bridge.js`: pending approval map, `approval/request` listener, card handling.
- `lib/index.js`: register/clean up the listener in the existing effect.
- `lib/config-api.js`: expose pending count in status diagnostics.
- `README.md` / `README.zh.md`: document the button flow and timeout.
- `test/approval.test.mjs`: node:test coverage for claim/delegate/validation/timeout.

## Verification

- `node --test` on the new tests and `node scripts/check.mjs`.
- Live: trigger a real approval in a WeCom-bound Session and confirm the card and
  decision update. If no live approval can be triggered, report that limit.
