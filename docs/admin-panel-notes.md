# Admin Panel Notes (deferred)

The admin panel will be implemented later by the website project. This repo keeps only the worker-side requirements that the admin panel will eventually rely on.

## Required admin panel capabilities

- Configure global inhouse defaults: game mode, region, DotaTV delay, league ID, publish gate, reservation TTL, idle expiry.
- View and manage bot account health, lobby status, and active session assignments.
- Expose moderation controls for warnings / bans, with separate Discord ID and Steam ID handling.
- Show lobby lifecycle events: created, published, started, finished, dropped, and the current public/private state.
- Provide a publish approval / publish limit policy UI for the `publishGateGames` rule.
- Present account-level metrics for distinct initiators, publish rate, and fill rate.
- Maintain separate admin-only UI state for ban ladders, appeal handling, and player moderation history.

## Worker-side API contract expected by the website/admin panel

The worker should emit these event types to Firestore for the orchestrator/UI:

- `lobby_created`
- `lobby_published`
- `lobby_locked`
- `lobby_unlocked`
- `lobby_state_update`
- `player_joined`
- `player_left`
- `player_slot_changed`
- `chat_message`
- `game_started`
- `game_ended`
- `slots_ready`
- `heartbeat`

These events should carry the active `inhouseState` payload so the website can render lobby visibility, publication, and reservation data without any admin-only backend work in this repo.
