# chatd redesign

## Introduction

`chatd` currently manages chat state, but the actual execution path is spread
across direct SQL mutations, worker acquisition and heartbeats, pubsub,
in-memory fanout, relay behavior, and HTTP handlers that can race one another.
That makes correctness hard to reason about, especially around stale workers,
interrupts, queued-message promotion, and effect callbacks.

The goal of this redesign is to make the chat runtime behave like a set of
explicit state machines with clearly separated responsibilities. In broad
strokes, it does that by:

- treating the chat snapshot in `chats` plus its durable projections
  (`chat_messages`, `chat_queued_messages`, pending action, files) as the
  source of truth,
- defining durable chat behavior as pure transitions applied through
  `ApplyTransitions(...)`,
- serializing durable transition application per chat by locking the durable
  snapshot row,
- making chat ownership and lease management explicit in the durable model,
- using runtime components that re-derive needed work from the latest durable
  state rather than from ad hoc in-memory control flow,
- fencing stale callbacks with `worker_id` and `history_epoch`, and
- separating durable chat semantics, local runtime control, and client stream
  assembly into distinct machines.

## Runtime overview

There are 5 high-level runtime components:

1. the **acquisition loop** is responsible for finding chats that should be
   owned and attempting `Acquire(worker_id)`,
2. the **heartbeat loop** is responsible for keeping owner leases fresh for
   chats this replica owns,
3. the **runner registry** is responsible for tracking locally owned chats,
   owning `ChatRunner` lifetime, and ensuring local ownership invariants hold,
4. the **ChatRunner** is responsible for reconciling one owned chat's local
   runtime to the latest durable state, and
5. the **GenerationSession** is responsible for performing one run attempt and
   reporting its outcome back to the `ChatRunner`.

```text
Replica runtime
│
├─ Acquisition loop
├─ Heartbeat loop
└─ Runner registry
      └─ ChatRunner (one per owned chat)
            └─ GenerationSession (at most one active per chat)
```

## Document map

This plan is organized into 3 state-machine sections:

- **Section 1: Durable chat state machine** covers the durable meaning of a
  chat and all state mutated through `ApplyTransitions(...)`.
- **Section 2: ChatRunner registry and control state machine** covers the local
  runtime that reacts to durable state: the multi-chat runner registry and the
  per-chat `ChatRunner` control machine.
- **Section 3: Stream state machine** gives a high-level description of the
  machine that assembles the client-visible chat stream.

## 1. Durable chat state machine

This section covers the durable meaning of a chat and all state mutated through
`ApplyTransitions(...)`.

### 1.1 Scope

This machine owns all **durable chat semantics**:

- direct transition application via `ApplyTransitions(...)`,
- serialized transition execution per chat,
- durable snapshot updates,
- committed message / queue / pending-action mutations,
- durable ownership state (`worker_id` and `heartbeat_at`), and
- durable notification emission after successful applies.

This machine does **not** define:

- registry behavior,
- `ChatRunner` local control behavior,
- `GenerationSession` lifecycle,
- connected stream attach behavior, or
- relay handshake details.

Committed transition application is serialized per chat by locking the durable
chat snapshot inside `ApplyTransitions(...)`.

### 1.2 Durable state

The current durable chat state is spread across:

- the `chats` table, which acts as the primary per-chat snapshot,
- `chat_messages`, which stores committed history,
- `chat_queued_messages`, which stores queued user messages, and
- other related durable projections used by the runtime.

In the redesign, the core idea stays the same: durable chat meaning lives in
that snapshot plus its projections. The redesign mainly changes **how** those
structures are mutated and how runtime components derive work from them.

Critical durable fields include:

- `status`,
- `history_epoch`,
- `snapshot_version`,
- `pending_action`,
- `worker_id`,
- `heartbeat_at`,
- `generation_attempt`, and
- `chat_messages.compressed` plus the usage metadata carried on assistant
  messages (`input_tokens`, `cache_read_tokens`, `cache_creation_tokens`, and
  `context_limit`).

The redesign treats chat compaction as ordinary `chat_messages` rows that alter
future prompt reconstruction through projection rules. Compaction is not a
separate durable execution status.

`snapshot_version` answers:

> which committed state changes are included in this snapshot?

Each successful `ApplyTransitions(...)` call advances `snapshot_version` once.
That single version advance is the committed watermark for the whole applied
transition bundle.

`history_epoch` answers:

> which committed prompt-history state was this session based on?

Every successful transition that mutates committed message history increments
`history_epoch`. Queue-only, ownership-only, and status-only transitions do not.
Every successful history-changing apply also resets `generation_attempt` to `0`.

`generation_attempt` answers:

> how many generation starts have been durably recorded for the current
> `history_epoch`?

It increments before a `GenerationSession` is launched. It does not by itself
change `status`, `history_epoch`, or ownership semantics.

`worker_id` and `heartbeat_at` form a per-chat owner lease.

Rules:

- `worker_id` identifies the replica that currently owns the chat.
- Ownership is orthogonal to execution status. A chat may be owned while
  `status` is `waiting`, `error`, `requires_action`, `running`, or
  `interrupting`.
- `running` does not guarantee a currently live effect. It means the durable
  snapshot says generation should be active when an owner reconciles the chat.
- `heartbeat_at` tracks liveness of the owner process, not of an individual LLM
  goroutine.
- Heartbeats do not advance `snapshot_version`.
- `Acquire(...)` may set `worker_id` from `NULL` or replace a stale owner.
- `Abandon(...)` clears `worker_id` and `heartbeat_at`.
- No other transition changes `worker_id`.

### 1.3 Transition application API

`ApplyTransitions(chat_id, transitions...)` is the only mechanism that mutates
durable chat state.

Rules:

- it applies one or more transitions for one chat in one DB transaction,
- it may be called by API handlers, the acquisition loop, or a `ChatRunner`,
- it returns the direct result to the caller; there is no durable result queue,
- there is no persistent idempotency layer; callers that want to retry must
  re-read snapshot state and call `ApplyTransitions(...)` again, and
- transition preconditions must support safe no-op or conflict rejection when
  the snapshot has already moved on.

Bundling rule:

- bundle multiple transitions only when the intermediate states are
  intentionally unobservable and need not survive crashes.

Allowed bundle examples:

- `ReorderQueue(qid, 0)` + `Interrupt`
- `ReorderQueue(qid, 0)` + `PromoteQueueHead`

Disallowed bundle examples:

- `Interrupt` + `RunInterrupted`

Those intermediate states are intentionally durable and must remain visible for
recovery and later reconciliation.

### 1.4 Transitions

#### External transitions

- `Create(initialUser)` creates a new chat with its initial user turn and lands
  in `running`.
- `DirectSend(m)` appends a user message directly to an idle chat and lands in
  `running`.
- `Enqueue(m)` appends a user message to the durable queue without changing the
  active history.
- `ReorderQueue(qid, new_pos)` moves a queued user message to a new durable
  queue position while preserving the relative order of all other queued
  messages. It does not change active history or chat status.
- `DeleteQueued(qid1, qid2, ...)` removes one or more queued messages without
  changing the active history.
- `Edit(k, replacement)` truncates active history at a user turn, inserts the
  replacement turn, and lands in `running`.
- `Archive` archives a chat.
- `Unarchive` clears the archived marker.

#### Internal transitions

- `Acquire(worker_id)` changes `worker_id` to the designated worker.
- `Abandon(origin_worker_id)` clears `worker_id`.
- `CommitStep(step)` appends one durable message suffix while remaining
  `running`. A committed step may append ordinary assistant/tool messages, and a
  compaction step may append a compressed summary boundary plus visible
  compaction tool-call and tool-result messages. `CommitStep(...)` requires a
  matching `history_epoch` and increments `history_epoch` on success.
- `EnterRequiresAction(calls)` records pending dynamic tool calls and lands in
  `requires_action`.
- `RunInterrupted(optionalPartialStep)` appends one final interrupted
  assistant/tool suffix if present, or finalizes interruption without a suffix
  if none is available, clears the interrupting state, and lands in `waiting`.
- `FinishWaiting` completes a run with no backlog and lands in `waiting`.
- `RecordGenerationAttempt` increments `generation_attempt` while remaining in
  `running`. It does not change `history_epoch`. If the incremented count
  exceeds the configured attempt limit, the runner may later emit
  `FinishError(...)` instead of launching a fresh `GenerationSession`.
- `PromoteQueueHead` removes the queue head, appends it to history as a user
  turn, and lands in `running`. When the system appends this transition
  automatically after a completed or interrupted run, the caller must enforce
  `archived = false`.
- `FinishError(err)` ends a running chat in `error`.

#### Recovery transitions

- `RecoverStaleRequiresAction(reason)` closes pending calls with synthetic error
  tool results and lands in `error`.

### 1.5 Execution-state projection

This is one durable state machine. Sections 1.5 and 1.6 show 2 projections of
that same machine for readability:

- the **execution-state projection**, which models `status`, queue backlog,
  pending action, and archived state, and
- the **ownership projection**, which models `worker_id`.

| Code | Meaning |
|---|---|
| `N` | chat does not exist |
| `W` | `status=waiting`, `Q=[]` |
| `E0` | `status=error`, `Q=[]` |
| `E1` | `status=error`, `Q≠[]` |
| `R0` | `status=running`, `Q=[]` |
| `R1` | `status=running`, `Q≠[]` |
| `I0` | `status=interrupting`, `Q=[]` |
| `I1` | `status=interrupting`, `Q≠[]` |
| `A0` | `status=requires_action`, `Q=[]`, `pendingCalls≠{}` |
| `A1` | `status=requires_action`, `Q≠[]`, `pendingCalls≠{}` |
| `XW` | archived idle chat (`archived=true`, `Q=[]`) |
| `XE0` | archived error chat (`archived=true`, `Q=[]`) |
| `XE1` | archived error chat (`archived=true`, `Q≠[]`) |

```mermaid
stateDiagram-v2
    direction LR

    [*] --> N

    N --> R0: Create

    W --> R0: DirectSend
    W --> R0: Edit
    W --> XW: Archive

    E0 --> R0: DirectSend
    E0 --> R0: Edit
    E0 --> XE0: Archive

    E1 --> E1: Enqueue
    E1 --> E1: ReorderQueue
    E1 --> E0: DeleteQueued / removed last queued
    E1 --> E1: DeleteQueued / queue still non-empty
    E1 --> R0: PromoteQueueHead / promoted last queued
    E1 --> R1: PromoteQueueHead / queue still non-empty
    E1 --> XE1: Archive

    R0 --> R0: RecordGenerationAttempt
    R0 --> R0: CommitStep
    R0 --> A0: EnterRequiresAction
    R0 --> I0: Interrupt
    R0 --> W: FinishWaiting
    R0 --> E0: FinishError
    R0 --> R1: Enqueue

    R1 --> R1: RecordGenerationAttempt
    R1 --> R1: CommitStep
    R1 --> A1: EnterRequiresAction
    R1 --> I1: Interrupt
    R1 --> E1: FinishError
    R1 --> R1: Enqueue
    R1 --> R1: ReorderQueue
    R1 --> R0: DeleteQueued / removed last queued
    R1 --> R1: DeleteQueued / queue still non-empty

    I0 --> I1: Enqueue
    I0 --> W: RunInterrupted

    I1 --> I1: Enqueue
    I1 --> I1: ReorderQueue
    I1 --> I0: DeleteQueued / removed last queued
    I1 --> I1: DeleteQueued / queue still non-empty
    I1 --> R0: RunInterrupted / promoted last queued
    I1 --> R1: RunInterrupted / queue still non-empty after promoting head

    A0 --> R0: SubmitToolResults
    A0 --> W: Interrupt
    A0 --> E0: RecoverStaleRequiresAction
    A0 --> A1: Enqueue

    A1 --> R1: SubmitToolResults
    A1 --> R0: Interrupt / closed pending calls and promoted last queued
    A1 --> R1: Interrupt / closed pending calls and promoted head, queue still non-empty
    A1 --> E1: RecoverStaleRequiresAction
    A1 --> A1: Enqueue
    A1 --> A1: ReorderQueue
    A1 --> A0: DeleteQueued / removed last queued
    A1 --> A1: DeleteQueued / queue still non-empty

    XW --> W: Unarchive
    XE0 --> E0: Unarchive
    XE1 --> E1: Unarchive
```

### 1.6 Ownership projection

`heartbeat_at` is intentionally not modeled as its own ownership-state node.
Lease freshness is a predicate over the current `heartbeat_at` value that is
consulted by `Acquire(...)` preconditions and by runtime acquisition logic.

| Code | Meaning |
|---|---|
| `U` | `worker_id IS NULL` |
| `O` | `worker_id IS NOT NULL` |

```mermaid
stateDiagram-v2
    direction LR

    [*] --> U

    U --> O: Acquire(worker_id)
    O --> O: Acquire(worker_id) / current owner lease stale
    O --> U: Abandon(origin_worker_id)
```

Rules:

- Except for `Acquire(...)` and `Abandon(...)`, transitions preserve
  `worker_id`.
- `heartbeat_at` is updated by lease renewal while a chat remains owned. That
  update does not advance `snapshot_version` and is not shown as a separate node
  in the ownership projection.
- The execution-state and ownership projections are combined by the same
  `ApplyTransitions(...)` calls. For example, `CommitStep(...)` changes only the
  execution-state/history projection, while `Acquire(...)` changes only the
  ownership projection.

### 1.7 Notification contract

Each successful `ApplyTransitions(...)` call that advances `snapshot_version`
emits committed post-apply notifications. No-op applies emit nothing.

There are 3 notification channels:

- `chat:ownership` is a global channel. Its payload is:
  - `chat_id`
  - `snapshot_version`
  - `worker_id`
- `chat:update:{chat_id}` is a per-chat control channel used by the
  `ChatRunner`. Its payload is:
  - `snapshot_version`
  - `worker_id`
  - `history_epoch`
  - `status`
- `chat:stream:{chat_id}` is a per-chat stream-assembly channel used by the
  client stream machine. Its payload is:
  - `snapshot_version`
  - `worker_id`
  - `history_epoch`
  - `generation_attempt`
  - `status`
  - stream-oriented ops that can update the local stream projection directly, or
    an explicit invalidation op when the receiver must repair from the database

Emission rules:

- `chat:update:{chat_id}` is emitted after every successful apply that advances
  `snapshot_version`.
- `chat:stream:{chat_id}` is emitted after every successful apply that advances
  `snapshot_version`.
- `chat:ownership` is emitted only when the apply changed `worker_id`, such as
  `Acquire(...)` or `Abandon(...)`.
- `chat:stream:{chat_id}` may inline enough data for the stream machine to
  update its in-memory projection without a DB read. When the committed change is
  too large or not safely expressible as an incremental delta, it emits an
  invalidation op instead and the receiver repairs from the durable snapshot.
- Notifications are post-commit, best-effort, and versioned.
- The current pubsub API is not assumed to provide transaction atomicity or
  commit-order delivery. Receivers must tolerate duplicates, drops, and
  reordering.
- Every receiver tracks the highest `snapshot_version` it has seen per chat.
  Notifications with `snapshot_version` less than or equal to that watermark are
  discarded.
- For the fields carried in a newer notification, the receiver may treat that
  notification as authoritative without an immediate DB read.
- Decisions that depend on omitted fields must fetch the full durable snapshot.
- Runtime startup recovery and periodic sweeps remain required for correctness.

### 1.8 Composite durable operations

#### Queue promotion decomposition

Promoting a queued message into history is retained as an external API concept, but it is not a
primitive durable transition.

It compiles atomically into lower-level transitions based on current state:

- if `status ∈ {waiting, error}`: append `ReorderQueue(qid, 0)` and
  `PromoteQueueHead`
- if `status = interrupting`: append only `ReorderQueue(qid, 0)`
- if `status ∈ {running, requires_action}`: append `ReorderQueue(qid, 0)` and
  `Interrupt`

#### Running interrupt

Interrupting an active run is **not** a single atomic transition. It is modeled
as:

1. `Interrupt`, which moves `running -> interrupting`
2. later `RunInterrupted(optionalPartialStep)`

The first transition requests cancellation and prevents fresh generation from
being relaunched from the snapshot. The second transition commits any final
partial suffix, if any, or finalizes interruption with no suffix, and lands in
`waiting`. If there are queued messages, the `RunInterrupted` transition will
promote the queue head into history and land in `running`.

#### Busy interrupt

The send message endpoint with interrupt semantics does **not** map
to a single abstract transition. It is modeled as two separate steps in a single
transaction:

1. `Enqueue(m)`
2. best-effort `InterruptRunning(...)`

### 1.9 Public API mapping

This section maps the current public endpoints that mutate chat state to the
transitions they should use in the redesign.

#### `POST /api/experimental/chats`

Handler today: `postChats` in `coderd/exp_chats.go`.

Current behavior:

- creates a new chat with its initial user turn.

Redesign mapping:

- `Create(initialUser)`

Expected API change:

- ideally none. It should still return the created chat directly.

#### `PATCH /api/experimental/chats/{chat}`

Handler today: `patchChat` in `coderd/exp_chats.go`.

Current behavior:

- updates labels,
- archives / unarchives chats,
- updates pin order.

Redesign mapping:

- labels / pin-order updates are outside the durable chat state machine and may
  stay as direct metadata updates,
- archiving uses `Archive`, and
- unarchiving uses `Unarchive`.

Expected API change:

- archiving becomes more restrictive: attempts to archive a chat outside the
  archived-idle precondition should fail rather than implicitly interrupting or
  draining the chat first.

#### `POST /api/experimental/chats/{chat}/messages`

Handler today: `postChatMessages` in `coderd/exp_chats.go`.

Current behavior:

- direct-send when idle,
- enqueue when busy,
- queue-first interrupt when `busy_behavior=interrupt`.

Redesign mapping:

- idle send: `DirectSend(m)`,
- busy queue: `Enqueue(m)`,
- busy interrupt: `Enqueue(m)` + `Interrupt`.

Expected API change:

- none preferred. It should still return either a directly inserted message or a
  queued message, depending on which transition path committed.

#### `PATCH /api/experimental/chats/{chat}/messages/{message}`

Handler today: `patchChatMessage` in `coderd/exp_chats.go`.

Current behavior:

- edits a user message and restarts from there.

Redesign mapping:

If we're in the `E0` or `W` state classes, the endpoint just applies the `Edit(k, replacement)` transition.
Otherwise, it first applies a transition sequence that'd move the chat into the `E0` or `W` state classes.

Here are the supported transition sequences:

- `W -> Edit(k, replacement)`
- `E0 -> Edit(k, replacement)`
- `E1 -> DeleteQueued(qid1, qid2, ...) -> E0` then same as from E0 to Edit
- `R0 -> FinishWaiting -> W` then same as from W to Edit
- `R1 -> DeleteQueued(qid1, qid2, ...) -> R0` then same as from R0 to Edit
- `I0 -> RunInterrupted(nil) -> W` then same as from W to Edit
- `I1 -> DeleteQueued(qid1, qid2, ...) -> I0` then same as from I0 to Edit
- `A0 -> Interrupt -> W` then same as from W to Edit
- `A1 -> DeleteQueued(qid1, qid2, ...) -> A0` then same as from A0 to Edit

Other transitions are not supported.

Expected API change:

- none preferred. It should still return the replacement message.

#### `DELETE /api/experimental/chats/{chat}/queue/{queuedMessage}`

Handler today: `deleteChatQueuedMessage` in `coderd/exp_chats.go`.

Current behavior:

- deletes a queued message by stable queued-message ID.

Redesign mapping:

- `DeleteQueued(qid)`

Expected API change:

- none.

#### `POST /api/experimental/chats/{chat}/queue/{queuedMessage}/promote`

Handler today: `promoteChatQueuedMessage` in `coderd/exp_chats.go`.

Current behavior:

- promotes a queued message into history.

Redesign mapping:

- this is **not** a primitive transition anymore,
- it becomes a state-dependent bundle built from:
  - `ReorderQueue(qid, 0)` + `PromoteQueueHead`, or
  - `ReorderQueue(qid, 0)` + `Interrupt`, or
  - just `ReorderQueue(qid, 0)`.

Expected API change:

- ideally none at the HTTP layer,
- but the response semantics may need to change if the operation no longer
  always inserts a history message immediately. In particular, when promotion is
  compiled into `ReorderQueue + Interrupt`, the promoted message is expected to
  appear later after interrupt finalization and queue-head promotion.
- this endpoint therefore likely needs the most product/API review.

#### `POST /api/experimental/chats/{chat}/interrupt`

Handler today: `interruptChat` in `coderd/exp_chats.go`.

Current behavior:

- interrupts a running chat,
- or closes a `requires_action` chat.

Redesign mapping:

- from `running`: `Interrupt`, then later `RunInterrupted(partial?)`,
- from `requires_action`: `Interrupt`.

Expected API change:

- probably none if we continue returning the chat snapshot after the immediate
  transition,
- but callers should expect `status=interrupting` as a new intermediate durable
  state before `waiting`.

#### `POST /api/experimental/chats/{chat}/tool-results`

Handler today: `postChatToolResults` in `coderd/exp_chats.go`.

Current behavior:

- validates and persists tool results,
- resumes chat processing.

Redesign mapping:

- `SubmitToolResults(results)`

Expected API change:

- none preferred.

## 2. ChatRunner registry and control state machine

This section covers the local runtime that reacts to durable state: the
multi-chat runner registry and the per-chat `ChatRunner` control machine.

### 2.1 Scope

This section owns:

- acquisition-loop behavior,
- heartbeat-loop behavior,
- runner registry behavior,
- per-chat `ChatRunner` control behavior,
- `GenerationSession` orchestration, and
- callback handling back into `ApplyTransitions(...)`.

This section does **not** own:

- durable chat semantics, or
- stream assembly and client-facing stream behavior.

### 2.2 Registry responsibilities

The runner registry is responsible for the multi-chat local ownership view.

Its responsibilities are:

- tracking the latest ownership observation for chats this replica cares about,
- owning `ChatRunner` lifetime,
- owning heartbeat enrollment for owned chats,
- reacting to ownership changes,
- coordinating startup recovery and periodic ownership sweeps, and
- coordinating graceful local release of ownership.

The acquisition loop and heartbeat loop are separate runtime components, but
they operate over the same local ownership surface that the registry maintains.

### 2.3 Registry invariants

The registry maintains these invariants:

- if the latest local ownership observation for a chat says `worker_id = me`,
  there is exactly one local `ChatRunner` for that chat,
- if the latest local ownership observation for a chat says `worker_id != me`,
  there is no local `ChatRunner` for that chat,
- every chat the registry currently believes this replica owns is enrolled in
  the registry-owned heartbeat set, and
- `ChatRunner` lifetime is registry-owned. A runner may stop local work when it
  observes ownership loss, but it does not decide whether it should keep
  existing. The registry closes it.

### 2.4 Registry inputs

The registry consumes:

- `chat:ownership` notifications,
- startup recovery results,
- periodic ownership sweep results,
- ownership-loss observations forwarded from `ChatRunner`s, and
- graceful shutdown or other explicit local release signals.

### 2.5 Registry behavior

The registry-centered multi-chat runtime behaves as follows:

- Ownership observations are merged by `snapshot_version`. For each chat, the
  highest-version ownership observation wins.
- On startup recovery, the runtime queries durable state for chats already owned
  by this replica, seeds the registry, and ensures their runners exist.
- On a newer ownership observation with `worker_id = me`, the registry ensures
  a runner exists for that chat and ensures the chat is enrolled in the
  heartbeat set.
- On a newer ownership observation with `worker_id != me`, the registry removes
  the chat from the heartbeat set and closes any runner for that chat.
- The acquisition loop wakes periodically and on newer `chat:ownership`
  notifications. It still queries durable state to determine which chats should
  be acquired.
- Acquisition candidates include at least:
  - `status = running`,
  - `status = interrupting`,
  - `status = requires_action` once its timeout threshold has been crossed.
- For each candidate chat, the acquisition loop may call:
  - `ApplyTransitions(chat_id, Acquire(worker_id = my_replica_id))`
- `Acquire(worker_id)` is what recovers stale ownership. A stale `running` chat
  is recovered by stale-owner takeover via `Acquire(...)`.
- Competing acquisition loops are serialized by the chat row lock taken by the
  acquisition-loop transaction before it decides whether to call
  `ApplyTransitions(..., Acquire(...))`.
- After taking that lock, the acquisition loop performs its own external
  durable re-check of lease freshness and recent acquisition state. Only if that
  re-check still says the chat is eligible does the transaction call
  `ApplyTransitions(..., Acquire(...))`; otherwise it skips the transition.
- This same-transaction lock plus external re-check ensures that at most one
  racing acquisition attempt proceeds to `Acquire(...)`, while the others see
  the winner's recent acquisition and back off.
- The heartbeat loop renews `heartbeat_at` for chats the registry currently
  believes are owned by this replica.
- During graceful shutdown or other explicit runtime release, the registry may
  apply `Abandon(origin_worker_id = my_replica_id)` for owned chats before
  closing their runners.

### 2.6 ChatRunner control machine scope

The per-chat `ChatRunner` control machine is responsible for reconciling one
owned chat's local runtime to the latest durable summary.

It owns:

- the local per-chat control state,
- the local `GenerationSession`, if any,
- per-chat reaction to newer summaries, and
- per-chat internal transition applies driven by reconciliation or callbacks.

It does **not** own:

- its own lifetime,
- global ownership tracking, or
- durable chat semantics.

### 2.7 ChatRunner inputs

A `ChatRunner` consumes:

- `chat:update:{chat_id}` notifications,
- full durable snapshot reads,
- `GenerationSession` callbacks, and
- registry close or shutdown signals.

On creation, the runner subscribes to `chat:update:{chat_id}` before reading
its initial durable snapshot.

### 2.8 Observed durable control summary

The `ChatRunner` reconciles against versioned durable observations. Each newer
owned observation is normalized to:

`DurableSummaryUpdate(V_new, H_new, C_new)`

Where:

- `V_new` is the durable `snapshot_version`,
- `H_new` is the durable `history_epoch`, and
- `C_new` is the durable core machine state class
  (`W`, `E0`, `E1`, `R0`, `R1`, `I0`, `I1`, `A0`, `A1`, `XW`, `XE0`, `XE1`).

For readability, the control-machine sections below write this transition as
`Observe(C_new)` and treat `(V_new, H_new)` as carried parameters.

If a pubsub payload does not carry enough information to derive `C_new`, the
runner reads the full durable snapshot and derives `C_new` before applying the
control-machine transition.

The runner tracks the highest `snapshot_version` it has seen for that chat and
ignores older observations.

A newer summary with `worker_id != me` is handled by the registry by closing the
runner. The per-chat runner state machine below describes only the owned-chat
case.

### 2.9 ChatRunner state model

The per-chat runner state is:

`ChatRunnerState(V, H, C, S)`

Where:

- `V` is the durable `snapshot_version` the runner is currently reconciling,
- `H` is the durable `history_epoch` the runner is currently reconciling,
- `C` is the durable core machine state class, and
- `S` is the runner stage for that snapshot, where `S ∈ {pending, active, done}`.

Convention:

- `C^p` means `ChatRunnerState(V, H, C, pending)`,
- `C^a` means `ChatRunnerState(V, H, C, active)`,
- `C^d` means `ChatRunnerState(V, H, C, done)`.

The runner may also hold at most one optional local effect handle, such as a
live `GenerationSession` or a `requires_action` timeout. That handle is not
part of `ChatRunnerState(V, H, C, S)`. It is local runtime state owned by the
procedure for the current stage.

### 2.10 ChatRunner transition API and atomicity

The control machine consumes 2 input kinds:

- `DurableSummaryUpdate(V_new, H_new, C_new)`, written below as `Observe(C_new)`,
- `AdvanceStage(name[, H_expected])`.

Completion-stage transitions may also carry the procedure-specific output needed
for the `ApplyTransitions(...)` call they emit.

The machine applies transitions through:

`ApplyChatRunnerTransition(ChatRunnerState(V, H, C, S), Event)`

Rules:

- each call is atomic,
- `Observe(C_new)` is the only transition that may change `V`, `H`, or `C`,
- `AdvanceStage(...)` changes only `S`,
- `AdvanceStage(...)` may only move:
  - `pending -> active`,
  - `active -> done`, or
  - `pending -> done`,
- events that do not match the current state are ignored, and
- an atomic transition may schedule at most one deferred local action after the
  state update. That deferred action later re-enters the machine through
  `AdvanceStage(...)` or a newer `Observe(...)`.

### 2.11 Observe transition and stage procedures

Define the procedure family for each core state class:

- `Proc(W)   = quiesce`
- `Proc(E0)  = quiesce`
- `Proc(E1)  = quiesce`
- `Proc(XW)  = quiesce`
- `Proc(XE0) = quiesce`
- `Proc(XE1) = quiesce`
- `Proc(R0)  = generate`
- `Proc(R1)  = generate`
- `Proc(I0)  = interrupt`
- `Proc(I1)  = interrupt`
- `Proc(A0)  = await_requires_action`
- `Proc(A1)  = await_requires_action`

`Observe(C_new)` behaves as follows:

If `V_new <= V`, the observation is stale and ignored. Otherwise:

- `C^p --Observe(C_new)--> C_new^p`
- `C^d --Observe(C_new)--> C_new^p`
- `C^a --Observe(C_new)--> C_new^a`
  if `Proc(C_new) = Proc(C)` and `H_new = H`
- `C^a --Observe(C_new)--> C_new^p`
  otherwise

When `Observe(C_new)` maps `C^a -> C_new^p`, any inherited local effect handle
is owned by the new pending procedure. The first `AdvanceStage(...)` for
`C_new` is responsible for consuming, canceling, or ignoring that inherited
local work.

Example:

- `R0^a --Observe(I0)--> I0^p`
- then `I0^p --StartInterruptFinalization--> I0^a`

`StartInterruptFinalization` begins interrupt finalization for the new snapshot.
It cancels or drains the inherited `GenerationSession` and obtains `partial?`,
if available. `CompleteInterruptFinalization` later emits
`ApplyTransitions(RunInterrupted(partial?))`.

### 2.12 AdvanceStage transition diagram

Convention:

- `C^p` means `ChatRunnerState(V, H, C, pending)`
- `C^a` means `ChatRunnerState(V, H, C, active)`
- `C^d` means `ChatRunnerState(V, H, C, done)`

```text
For C ∈ {W, E0, E1, XW, XE0, XE1}:
  C^p --Quiesce--> C^d

For C ∈ {R0, R1}:
  C^p --StartGeneration / RecordGenerationAttempt--> C^a
  C^a --CompleteGeneration / generation outcome--> C^d
  C^a --CompleteGeneration / FinishError(attempt limit exceeded)--> C^d

For C ∈ {I0, I1}:
  C^p --StartInterruptFinalization--> C^a
  C^a --CompleteInterruptFinalization--> C^d

For C ∈ {A0, A1}:
  C^p --StartAwaitRequiresAction--> C^a
  C^a --CompleteRequiresActionRecovery--> C^d
```

Out-of-band fail-stop path:

```text
any C^p or C^a --ProcedureFailed--> [runner terminated]
[runner terminated] --registry restart from latest durable snapshot--> C_new^p
```

Stage-transition meanings:

- `Quiesce` means there is no runner-owned forward work for that snapshot.
- `StartGeneration` starts the generation procedure for `(V, H, C)`. It first
  emits `ApplyTransitions(RecordGenerationAttempt)` for that snapshot.
- `CompleteGeneration` emits the `ApplyTransitions(...)` call(s) that commit the
  generation outcome for `(V, H, C)` and then advances the runner to `C^d`.
  If `RecordGenerationAttempt` pushed `generation_attempt` past the attempt
  limit, `CompleteGeneration` emits `ApplyTransitions(FinishError(...))`
  instead of launching or completing a `GenerationSession`.
- `StartInterruptFinalization` starts the interrupt-finalization procedure for
  `(V, H, C)`.
- `CompleteInterruptFinalization` emits
  `ApplyTransitions(RunInterrupted(partial?))` for `(V, H, C)` and then
  advances the runner to `C^d`.
- `StartAwaitRequiresAction` arms the local wait/timer for `(V, H, C)`.
- `CompleteRequiresActionRecovery` emits
  `ApplyTransitions(RecoverStaleRequiresAction(...))` for `(V, H, C)` after the
  timeout path wins and then advances the runner to `C^d`.

### 2.13 Stage-advance guards and stale local events

`AdvanceStage(...)` transitions are conditional.

Asynchronous stage completions must carry the `history_epoch` they were started
for. For readability, this section writes those as:

- `AdvanceStage(CompleteGeneration, H_expected)`
- `AdvanceStage(CompleteInterruptFinalization, H_expected)`
- `AdvanceStage(CompleteRequiresActionRecovery, H_expected)`

Rules:

- `AdvanceStage(...)` is accepted only if the current state still matches the
  expected core-state family, stage, and `history_epoch`.
- Otherwise the event is stale and ignored.
- `snapshot_version` is intentionally not part of this guard. Queue-only or
  status-only updates may advance `snapshot_version` without changing the
  underlying `generate`, `interrupt`, or `requires_action` episode.

Examples:

- `AdvanceStage(CompleteRequiresActionRecovery, H_expected)` is accepted only
  from `A0^a` or `A1^a` with `H = H_expected`.
- `AdvanceStage(CompleteGeneration, H_expected)` is accepted only from `R0^a`
  or `R1^a` with `H = H_expected`.
- `AdvanceStage(CompleteInterruptFinalization, H_expected)` is accepted only
  from `I0^a` or `I1^a` with `H = H_expected`.

This in-memory guard complements the durable core-machine guard. For example,
`RecoverStaleRequiresAction(...)` must still verify that the durable chat is
still in `requires_action` for the expected `history_epoch` before mutating
state.

### 2.14 Projected prompt and procedure interaction

When `StartGeneration` launches a `GenerationSession`, it builds the next model
prompt from projected durable history rather than from raw `chat_messages`
append order.

Projected prompt rules:

- Chat compaction is represented by ordinary durable messages with
  `compressed = true`.
- The latest compressed, model-visible summary message defines the current
  compaction boundary.
- The projected prompt includes:
  - all non-compressed system messages,
  - the latest compressed summary boundary message, and
  - all later non-compressed model-visible messages.
- Earlier non-system messages before that boundary do not contribute to future
  model prompts.
- Visible compaction UI messages may remain in transcript history, but they do
  not define the compaction boundary.
- The summary boundary message is projected to the model as a `user` message.
  This preserves a non-system continuation point after compaction.
- The latest projected assistant usage observation is the newest assistant
  message in the projected prompt that carries persisted usage metadata.
- Every launched `GenerationSession` is bound to the current projected prompt at
  durable `history_epoch = N`. That `history_epoch` becomes part of the stage
  guard and the callback fencing basis.
- When the runner needs to create a session for a `running` chat, it compares
  that latest projected assistant usage observation against the effective
  compaction threshold and chooses between a normal generation session and a
  compaction session.

Procedure interaction rules:

- There is no separate durable `StartRun` transition and no `pending` status.
  Transitions that admit runnable work place the chat directly into `running`.
- `running` means generation should be active whenever an owner reconciles the
  chat. It does not imply a currently live effect.
- `R0^p` and `R1^p` advance to `R0^a` / `R1^a` through `StartGeneration`.
- `StartGeneration` first emits `ApplyTransitions(RecordGenerationAttempt)` for
  the current `(V, H, C)`.
- If the returned durable snapshot shows `generation_attempt > 5`, the runner
  does not launch a `GenerationSession`. It instead proceeds through
  `CompleteGeneration`, which emits `ApplyTransitions(FinishError(...))` for the
  current snapshot.
- Otherwise, while in `R0^a` or `R1^a`, exactly one local `GenerationSession`
  exists.
- `GenerationSession` is a dumb effect executor for one model call against the
  current projected prompt. It never decides whether more work should run next,
  and it never decides whether the next session should be a normal generation
  session or a compaction session.
- The `ChatRunner` is the only component that decides whether to launch another
  `GenerationSession`, and what kind of session to launch.
- A compaction session persists ordinary durable messages through
  `CommitStep(...)`. It does not introduce a separate durable status, and it
  does not change `worker_id` or ownership semantics.
- `GenerationSession`s never mutate durable chat state directly. They report
  back to the local `ChatRunner`.
- `Observe(I0)` or `Observe(I1)` from `R0^a` / `R1^a` does not directly apply
  `RunInterrupted(...)`. It installs `I0^p` / `I1^p`. The subsequent
  `StartInterruptFinalization` procedure is responsible for canceling or
  draining the inherited `GenerationSession` and obtaining `partial?`, if any.
  `CompleteInterruptFinalization` then emits
  `ApplyTransitions(RunInterrupted(partial?))`.
- `I0^a` and `I1^a` never launch a fresh `GenerationSession`. They only
  finalize the currently interrupting snapshot.
- `A0^a` and `A1^a` are timer-waiting states. While in those states, the runner
  waits either for a newer durable summary caused by submitted tool results or
  for the timeout path that leads to `CompleteRequiresActionRecovery`.
- `E0`, `E1`, `XW`, `XE0`, and `XE1` are terminal for the runner. The runner
  only quiesces them. User actions may later produce a newer durable summary
  that re-enters another state class.

### 2.15 Callback apply rules

Effect callback transitions are applied through `ApplyTransitions(...)`.

Rules:

- every effect callback transition must carry the runner's `origin_worker_id`
  and the expected `history_epoch`,
- apply verifies `origin_worker_id == chats.worker_id` and
  `history_epoch == chats.history_epoch`,
- `CommitStep`, `EnterRequiresAction`, `FinishError`, and
  `RecordGenerationAttempt` require `status = running`,
- compaction-step callbacks use the same `CommitStep(...)` fencing and do not
  bypass `origin_worker_id` / `history_epoch` checks,
- every successful history-changing apply increments `history_epoch`,
- every successful history-changing apply resets `generation_attempt` to `0`,
- status-only and pending-action-only applies do not increment `history_epoch`,
- `RecordGenerationAttempt` increments `generation_attempt` without changing
  `history_epoch`,
- `RunInterrupted` requires `status = interrupting`,
- `RecoverStaleRequiresAction` requires `status = requires_action`, and
- mismatches must no-op or reject without mutating durable state.

The runner emits asynchronous `AdvanceStage(...)` completions only for the
current active snapshot/procedure. Completion events are accepted only when the
current runner state still matches the expected core-state family, stage, and
`history_epoch`; otherwise they are stale and ignored.

### 2.16 Failure handling

This revision does not specify in-process retry behavior.

Rules:

- If a local runner procedure fails to complete its current transition, the
  `ChatRunner` terminates instead of recovering in place.
- A terminated runner is restarted, if needed, only by the registry from the
  latest durable snapshot.
- If durable ownership still says `worker_id = me`, the registry may create a
  fresh runner that starts again from `ChatRunnerState(V, H, C, pending)`.
- This design intentionally prefers fail-stop restart from durable state over
  in-process retries.
- The durable `generation_attempt` counter bounds repeated crash or restart
  loops for runnable chats by eventually forcing `FinishError(...)` for the
  current `history_epoch`.
- If a core-machine apply fails because its preconditions no longer hold, the
  runner treats the local procedure as stale and waits for a newer durable
  summary or for the polling fallback to refresh the snapshot.
- Compaction-session failure may be surfaced in transcript, metrics, or
  logging, but this revision does not specify automatic retry or recovery
  policy beyond normal snapshot refresh.
- If the `chat:ownership` subscription reports errors, the registry schedules
  ownership sweeps using exponential backoff with jitter and coalesces repeated
  failures so a broken pubsub connection cannot cause a hot loop.
- Startup recovery and periodic ownership sweeps repair missed ownership
  notifications.
- The acquisition loop remains correct even if ownership notifications are
  dropped, because durable state is still queried before `Acquire(...)`.

## 3. Stream state machine

This section covers the per-connection machine behind
`GET /api/experimental/chats/{chat}/stream`. Its job is to maintain one
serialized in-memory client projection for that chat: the committed message
list, the queued-message projection, pending action, and the current preview
stream tail.

All external inputs are normalized into local stream-machine transitions. Only
that local machine mutates the in-memory projection or emits client-visible
stream events.

### 3.1 Scope

This machine owns:

- the lifetime of one connected chat-stream subscriber,
- initial snapshot assembly for that subscriber,
- the in-memory client projection for that connection,
- fast-path reconciliation driven by `chat:stream:{chat_id}` deltas,
- owner-worker preview binding through `/stream/parts`,
- fallback repair from the database, and
- filtering stale or duplicate streaming parts before they reach the client.

It does **not** own:

- durable chat semantics,
- `ChatRunner` or `GenerationSession` lifetime,
- ownership acquisition or heartbeating, or
- client rendering behavior.

### 3.2 Endpoint surface and compatibility goals

The client-visible endpoint remains:

`GET /api/experimental/chats/{chat}/stream`

Rules:

- It stays a WebSocket endpoint.
- It continues to send batched `[]ChatStreamEvent` payloads.
- It keeps the current client-visible event kinds: `message_part`, `message`,
  `status`, `error`, `queue_update`, `retry`, and `action_required`.
- The required client-visible semantic changes are:
  - `status` may now be `interrupting`,
  - `pending` is never emitted.
- Apart from those changes, this revision should not change the client-visible
  `/stream` schema unless we later find a correctness gap.

To avoid using the client-visible endpoint as a replica relay surface, add a
new replica-facing endpoint:

`GET /api/experimental/chats/{chat}/stream/parts`

That endpoint exists so the stream machine can subscribe to the current owner's
preview feed without going through the full client stream assembly path.

The stream machine does **not** distinguish between a local owner and a remote
owner. It always resolves the current `worker_id` to that worker's stream
address and dials `/stream/parts`. If the current owner is this replica, it
still dials itself.

### 3.3 Inputs

A per-connection stream machine consumes:

- stream connect and disconnect,
- `chat:stream:{chat_id}` delta notifications,
- the initial bootstrap snapshot from the database,
- periodic durable summary checks from the database,
- owner-worker address resolution from `worker_id`,
- the owner worker's `/stream/parts` feed, and
- optional transient retry / error payloads carried by stream deltas.

The stream machine treats pubsub as the only source of incremental committed
stream transitions. The database is used only to bootstrap a fresh stream or to
perform periodic summary checks that may force a rebuild.

### 3.4 Observed durable stream summary

The stream machine reconciles against the latest durable observation:

`StreamSummary(V, H, A, C, W)`

Where:

- `V` is `snapshot_version`,
- `H` is `history_epoch`,
- `A` is durable `generation_attempt`,
- `C` is the durable core state class from Section 1
  (`W`, `E0`, `E1`, `R0`, `R1`, `I0`, `I1`, `A0`, `A1`, `XW`, `XE0`, `XE1`),
  and
- `W` is `worker_id`, which may be `NULL`.

The stream machine tracks the highest `snapshot_version` it has seen for the
connection and ignores older observations.

Define the current preview episode as:

`Episode(H, A)`

An episode exists exactly when:

- `C ∈ {R0, R1, I0, I1}`, and
- `A > 0`.

Rationale:

- `running` and `interrupting` are the only durable states in which preview
  parts may still be relevant,
- `requires_action`, `waiting`, `error`, and archived states are preview-inactive
  states, and
- `generation_attempt` fences retries within the same `history_epoch`.

### 3.5 Stream delta channel

The dedicated per-chat stream-assembly channel is:

`chat:stream:{chat_id}`

A stream delta is:

`StreamDelta(V, H, A, C, W, ops[])`

Where `V`, `H`, `A`, `C`, and `W` are the latest durable summary fields and
`ops[]` are stream-oriented projection ops such as:

- `AppendMessages(after_message_id, messages[])`,
- `ReplaceQueue(queued_messages[])`,
- `SetActionRequired(tool_calls[])`,
- `ClearActionRequired`,
- `SetRetry(payload)`,
- `SetTransientError(payload)`,
- `InvalidateMessages`, and
- `InvalidateAll`.

Rules:

- Every successful apply that advances `snapshot_version` emits a newer
  `StreamDelta(...)`.
- The delta channel may inline enough committed data for the stream machine to
  advance without a DB read.
- When the committed change is too large or not safely expressible as an
  incremental delta, such as a history rewrite or other non-append edit, the
  channel emits an invalidation op instead.
- Deltas are post-commit, best-effort, and may be duplicated, dropped, or
  reordered.
- `snapshot_version` is the ordering key for committed stream state. There is no
  separate durable stream version.

### 3.6 Parts stream contract

`/stream/parts` is chat-scoped and worker-scoped. It is **not** episode-scoped.

Rules:

- The stream machine binds to the current owner worker only.
- If the owner worker stays the same across episode changes, the parts
  connection stays open.
- If `worker_id` changes, the old parts connection is closed and the stream
  machine dials the new owner worker.
- `/stream/parts` accepts an optional resume cursor
  `after = PartCursor(history_epoch, generation_attempt, seq)`.
- Every part event carries:
  - `history_epoch`,
  - `generation_attempt`,
  - `seq`,
  - `role`, and
  - `part`.
- `seq` is episode-local. If all preview parts for one generation session were
  placed in an array, `seq` is that part's zero-based index in the array.
- A `GenerationSession` may publish parts only after `RecordGenerationAttempt`
  has durably recorded the current `(history_epoch, generation_attempt)`.
- The resume cursor is valid only for reconnecting to the same worker and only
  within the same episode `(history_epoch, generation_attempt)`.
- To fetch preview beginning with the first part of an episode, the caller omits
  the cursor entirely. There is no cursor value that means "before seq 0".
- If the parts connection drops while `worker_id` still points at the same
  owner, the stream machine reconnects with the last accepted
  `PartCursor(history_epoch, generation_attempt, seq)`.
- If the worker has already moved on to a newer episode and cannot resume the
  requested cursor, it attaches live from the current episode instead of
  replaying across episode boundaries.

### 3.7 Local state model

The per-subscriber stream state is:

`ClientStreamState(Summary, Transcript, Queue, Action, Preview, Binding, Gap)`

Where:

- `Summary = StreamSummary(V, H, A, C, W)`,
- `Transcript` is the in-memory ordered committed message list plus the highest
  durable `chat_messages.id` already emitted to the client,
- `Queue` is the current queued-message projection,
- `Action` is the current pending-action projection,
- `Preview` is the current preview tail for the active episode, if any,
- `Binding ∈ {detached, bound(worker_id, last_cursor)}` describes the current
  owner-worker parts connection, where
  `last_cursor = PartCursor(history_epoch, generation_attempt, seq)` for the
  last accepted preview part on that binding, and
- `Gap` tracks whether the stream machine is waiting for one or more missing
  committed deltas, including:
  - the next missing `snapshot_version`,
  - a timer of up to 2 seconds,
  - and an ordered buffer of future deltas with a hard cap of 16 buffered
    deltas.

All input sources feed one serialized per-connection event loop. Only that loop
may change `ClientStreamState(...)` or emit client-visible events.

### 3.8 Local transition API

The stream machine applies transitions through:

`ApplyStreamTransition(ClientStreamState, Event)`

Normalized input events are:

- `ObserveDelta(StreamDelta)`,
- `ObservePart(Part)`,
- `ObserveSummaryCheck(StreamSummary)`, and
- `ForceRebuild(reason)`.

Core local transitions are:

- `AdvanceSummary(V, H, A, C, W)`,
- `BindWorker(worker_id)`,
- `UnbindWorker`,
- `StartEpisode(H, A)`,
- `AppendCommittedMessages(messages[])`,
- `ReplaceQueue(queued_messages[])`,
- `SetActionRequired(tool_calls[])`,
- `ClearActionRequired`,
- `AppendPreviewPart(part)`,
- `SetRetry(payload)`,
- `SetTransientError(payload)`,
- `BeginGapWait(expected_version)`,
- `BufferFutureDelta(delta)`,
- `ClearGap`, and
- `ForceRebuild(reason)`.

Each transition is applied atomically relative to the local connection state and
may emit zero or more client-visible events.

### 3.9 Source normalization rules

`ObserveDelta(StreamDelta(V_new, H_new, A_new, C_new, W_new, ops[]))` behaves as
follows:

- If `V_new <= V`, the delta is stale or duplicate and is ignored.
- If no gap is active and `V_new = V + 1`, apply `AdvanceSummary(...)` and then
  normalize `ops[]` into the corresponding local transitions.
- If `H_new != H` or `A_new != A`, apply `StartEpisode(H_new, A_new)`.
  `StartEpisode(...)` clears any preview that was already sent for the old
  episode, even if `worker_id` is unchanged.
- If `W_new != W`, apply `BindWorker(W_new)` or `UnbindWorker`.
- If no gap is active and `V_new > V + 1`, apply `BeginGapWait(V + 1)` and
  `BufferFutureDelta(delta)`.
- If a gap is already active and `V_new >= expected_version`, buffer the delta in
  version order.
- If buffering the future delta queue would exceed 16 entries, apply
  `ForceRebuild("gap buffer overflow")`.
- If the missing versions arrive before the gap timer expires, apply them in
  order, then drain any newly contiguous buffered deltas, then `ClearGap`.
- If the gap timer reaches 2 seconds before the missing versions arrive, apply
  `ForceRebuild("gap timeout")`.

While a gap is active, the machine continues forwarding preview parts according
to the last successfully applied durable summary. It behaves as though the
missing committed delta has not been observed yet.

`ObservePart(Part(seq, H_part, A_part, role, part))` behaves as follows:

- accept it only if `Binding = bound(W, last_cursor)` or
  `Binding = bound(W, nil)`,
- accept it only if `Episode(H_part, A_part) = Episode(H, A)`,
- accept it only if either no cursor has been accepted yet for that episode or
  `seq > last_cursor.seq`,
- then apply `AppendPreviewPart(part)` and advance the binding cursor to
  `PartCursor(H_part, A_part, seq)`, and
- otherwise drop it as stale or duplicate.

`ObserveSummaryCheck(StreamSummary(V_chk, H_chk, A_chk, C_chk, W_chk))` behaves
as follows:

- If `StreamSummary(V_chk, H_chk, A_chk, C_chk, W_chk) = StreamSummary(V, H, A, C,
  W)`, ignore it.
- Otherwise apply `ForceRebuild("summary mismatch")`.

The summary check is not a source of incremental transitions. It only confirms
that the local stream is still synchronized or forces a rebuild if it is not.

### 3.10 Worker binding and episode-change rules

Binding is keyed by owner worker, not by preview episode.

Rules:

- If `worker_id` stays the same, the machine keeps the same `/stream/parts`
  connection open across `history_epoch` and `generation_attempt` changes.
- If `worker_id` changes, the machine reconnects to the new owner worker.
- If durable state changes from `running` to `interrupting` without changing
  `(history_epoch, generation_attempt, worker_id)`, the machine keeps the parts
  connection open.
- If `generation_attempt` changes after preview parts were already sent, the
  machine applies `StartEpisode(H_new, A_new)`, which clears the old preview
  immediately. New parts are then accepted only for the new episode.
- If `history_epoch` changes after preview parts were already sent, the machine
  also applies `StartEpisode(H_new, A_new)` and clears the old preview
  immediately.
- If the durable summary becomes preview-inactive, the machine closes the parts
  binding and clears preview state.

### 3.11 Cleared-history and rewrite handling

Append-only committed history can be projected incrementally. Non-append history
changes cannot.

Rules:

- Edit, truncate, clear-context, or any other history rewrite is represented on
  `chat:stream:{chat_id}` by `InvalidateMessages` or `InvalidateAll`, not by a
  misleading append delta.
- Invalidation does not try to compute a local committed-message replacement.
- Instead it applies `ForceRebuild("history invalidation")`.
- This matches the spirit of the current implementation more closely than
  inventing a new in-band committed-message replacement event. Today, edited
  history is rebuilt from durable state rather than incrementally rewritten
  through the stream path alone.

### 3.12 Client emission rules

The serialized local transitions map to client-visible output as follows:

- `AppendCommittedMessages(...)` emits one or more `message` events,
- `ReplaceQueue(...)` emits `queue_update`,
- `AdvanceSummary(...)` emits `status` when the durable status changed,
- `SetActionRequired(...)` emits `action_required`,
- `SetRetry(payload)` emits `retry`,
- `SetTransientError(payload)` emits `error`,
- `AppendPreviewPart(part)` emits `message_part`, and
- `StartEpisode(...)` clears local preview state before any later `message_part`
  events for the new episode are emitted.

`ClearActionRequired`, `BeginGapWait(...)`, `BufferFutureDelta(...)`, and
`ClearGap` are local coordination transitions. They may emit no direct client
update.

`ForceRebuild(...)` emits no in-band client event. It closes the websocket so
that the client reconnects and reboots the stream from a fresh snapshot.

### 3.13 Failure handling and resync

Rules:

- The stream machine reads from the database only on initial bootstrap and
  periodic summary checks.
- The stream machine never diffs full DB snapshots into incremental local
  transitions after startup.
- If `chat:stream:{chat_id}` drops, duplicates, or reorders messages,
  `snapshot_version` still lets the machine discard stale deltas and detect
  missing committed updates.
- If the parts binding fails, the machine keeps the delta subscription alive and
  retries only if the latest durable summary still wants the same worker
  binding.
- If a summary check, invalidation op, or unresolved version gap forces a
  rebuild, the current websocket is terminated and the client reconnects from
  durable state.
- If the machine can no longer produce a coherent assembled stream for the
  connection, it may terminate the websocket and let the client reconnect from
  durable state.

### 3.14 Compaction-specific stream rules

- Compaction uses the same episode model as any other generation attempt.
- Compaction tool-call and tool-result messages appear as ordinary preview parts
  and later as ordinary durable `message` events.
- The compressed summary boundary itself is model-visible only. It affects
  future prompt reconstruction, not the user-visible transcript.
