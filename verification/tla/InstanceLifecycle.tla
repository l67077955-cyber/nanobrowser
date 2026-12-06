--------------------------- MODULE InstanceLifecycle ---------------------------
(***************************************************************************)
(* Model of the agent lifecycle in chrome-extension/src/background/         *)
(* index.ts (startForPanel, the new_task / follow_up_task handlers,         *)
(* subscribeToExecutorEvents) and services/instances.ts.                    *)
(*                                                                         *)
(* Real code, abbreviated (line numbers of the working tree):               *)
(*   follow_up_task 307-334:                                                *)
(*     instance = instances.get(taskId) ?? newInstance(taskId)              *)
(*     if (!instance.active && runningInstances().length >= MAX_RUNNING)    *)
(*         throw tooManyAgents()          <-- no check when already active  *)
(*     await startForPanel(instance, port, prepare)                         *)
(*   prepare (follow-up) 309-332:                                           *)
(*     await context.resumeLastTab(); await placeInstance(...)              *)
(*     executor = instance.executor                                         *)
(*     if (executor && !executor.stopped &&                                 *)
(*         instance.settingsVersion === settingsVersion) {                  *)
(*         executor.addFollowUpTask(task); return executor   <-- reused     *)
(*     }                                                                    *)
(*     await executor?.cancel(); return setupExecutor(...)    <-- new one   *)
(*   startForPanel 525-566:                                                 *)
(*     instance.active = true                     (synchronous, 529)        *)
(*     void setSessionTaskState('running')        (fire and forget, 532)    *)
(*     executor = await prepare()                 (async: placement)        *)
(*     instance.executor = executor               (540)                     *)
(*     subscribeToExecutorEvents(instance, executor)  (541)                 *)
(*     run = executor.execute()                   (542, no re-entrancy      *)
(*     instance.run = run                          guard anywhere)           *)
(*     await run; finally: if (instance.run === run) { run = null;          *)
(*        active = false; pruneInstances() }                                *)
(*     catch: instance.active = false              (prepare threw, 549)     *)
(*   executor.execute() 440-450: context.nSteps = 0; this.running = true   *)
(*     for (step = 0; step < allowedMaxSteps; step++) ... nSteps++ (785)    *)
(*   executor.cancel() 854 / types.ts stop(): stopped = true,               *)
(*     resolveConfirmation(false), answerQuestion(null),                    *)
(*     setTimeout(() => controller.abort(), 300)   <-- the loop lives on    *)
(*   terminal event 1143: if (executor !== instance.executor) return;      *)
(*     ... await executor.cleanup()   (detaches the pages it holds)         *)
(*   pruneInstances 96-99: deletes idle instances, cleanup() of none        *)
(*                                                                         *)
(* What is modelled: two starts may be in flight for one chat; a start     *)
(* may reuse the executor it finds or build a new one; a prepare may fail;  *)
(* an executor that was replaced keeps running until it ends by itself,     *)
(* and its terminal event (cleanup included) is dropped; every loop on an   *)
(* instance shares one BrowserContext and one context.nSteps, and each      *)
(* execute() resets that counter.                                           *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS
    Tasks,        \* chats
    MaxRunning,   \* MAX_RUNNING
    MaxExec,      \* bound on executor versions per chat
    MaxSettings,  \* bound on settings changes
    MaxSteps      \* maxSteps

VARIABLES
    active,     \* active[t]: a start was asked for and its run has not ended
    prep,       \* prep[t]: prepare() calls in flight
    exec,       \* exec[t]: version of the executor the instance holds, 0 = none
    stopped,    \* stopped[t]: that executor was cancelled (cancel() was called)
    sv,         \* sv[t]: settingsVersion it was set up with
    loopOf,     \* loopOf[t][i]: executor version loop i runs on, 0 = free
    loopSteps,  \* loopSteps[t][i]: steps loop i has taken (its own `step`)
    owner,      \* owner[t]: the loop that is instance.run, 0 = none
    pages,      \* pages[t][v]: executor version v holds attached pages
    steps,      \* steps[t]: context.nSteps, shared by every loop of the chat
    gsv         \* the settings version the next executor is built with

vars == <<active, prep, exec, stopped, sv, loopOf, loopSteps, owner, pages,
          steps, gsv>>

Versions == 1..MaxExec
Loops == 1..2
MaxShared == 2 * MaxSteps   \* two loops on one counter

Init ==
    /\ active = [t \in Tasks |-> FALSE]
    /\ prep = [t \in Tasks |-> 0]
    /\ exec = [t \in Tasks |-> 0]
    /\ stopped = [t \in Tasks |-> FALSE]
    /\ sv = [t \in Tasks |-> 0]
    /\ loopOf = [t \in Tasks |-> [i \in Loops |-> 0]]
    /\ loopSteps = [t \in Tasks |-> [i \in Loops |-> 0]]
    /\ owner = [t \in Tasks |-> 0]
    /\ pages = [t \in Tasks |-> [v \in Versions |-> FALSE]]
    /\ steps = [t \in Tasks |-> 0]
    /\ gsv = 0

\* A panel asks for a start on chat t. The guard refuses only a chat that is
\* not active yet when the limit is reached; a second start for a chat that
\* is already active is let through.
Start(t) ==
    /\ prep[t] < 2
    /\ active[t] \/ Cardinality({u \in Tasks : active[u]}) < MaxRunning
    /\ active' = [active EXCEPT ![t] = TRUE]
    /\ prep' = [prep EXCEPT ![t] = prep[t] + 1]
    /\ UNCHANGED <<exec, stopped, sv, loopOf, loopSteps, owner, pages, steps, gsv>>

\* prepare() found an executor it may reuse: execute() is called on the one
\* that is already there.
PrepareReuse(t, i) ==
    /\ prep[t] > 0
    /\ loopOf[t][i] = 0
    /\ exec[t] > 0
    /\ ~stopped[t]
    /\ sv[t] = gsv
    /\ prep' = [prep EXCEPT ![t] = prep[t] - 1]
    /\ loopOf' = [loopOf EXCEPT ![t][i] = exec[t]]
    /\ loopSteps' = [loopSteps EXCEPT ![t][i] = 0]
    /\ owner' = [owner EXCEPT ![t] = i]
    /\ pages' = [pages EXCEPT ![t][exec[t]] = TRUE]
    /\ steps' = [steps EXCEPT ![t] = 0]          \* execute() resets nSteps
    /\ UNCHANGED <<active, exec, stopped, sv, gsv>>

\* prepare() built a new executor. The one it replaces keeps running until it
\* ends by itself, and its terminal event will find it is no longer current.
PrepareNew(t, i) ==
    /\ prep[t] > 0
    /\ loopOf[t][i] = 0
    /\ exec[t] < MaxExec
    /\ (exec[t] = 0 \/ stopped[t] \/ sv[t] # gsv)
    /\ prep' = [prep EXCEPT ![t] = prep[t] - 1]
    /\ exec' = [exec EXCEPT ![t] = exec[t] + 1]
    /\ stopped' = [stopped EXCEPT ![t] = FALSE]
    /\ sv' = [sv EXCEPT ![t] = gsv]
    /\ loopOf' = [loopOf EXCEPT ![t][i] = exec[t] + 1]
    /\ loopSteps' = [loopSteps EXCEPT ![t][i] = 0]
    /\ owner' = [owner EXCEPT ![t] = i]
    /\ pages' = [pages EXCEPT ![t][exec[t] + 1] = TRUE]
    /\ steps' = [steps EXCEPT ![t] = 0]
    /\ UNCHANGED <<active, gsv>>

\* prepare() threw (placement failed, the executor could not be built): the
\* chat stops counting as running, whatever else was started for it.
PrepareFail(t) ==
    /\ prep[t] > 0
    /\ prep' = [prep EXCEPT ![t] = prep[t] - 1]
    /\ active' = [active EXCEPT ![t] = FALSE]
    /\ UNCHANGED <<exec, stopped, sv, loopOf, loopSteps, owner, pages, steps, gsv>>

\* A loop takes a step: it increments its own `step` and the shared nSteps.
Step(t, i) ==
    /\ loopOf[t][i] # 0
    /\ loopSteps[t][i] < MaxSteps
    /\ steps[t] < MaxShared
    /\ loopSteps' = [loopSteps EXCEPT ![t][i] = @ + 1]
    /\ steps' = [steps EXCEPT ![t] = @ + 1]
    /\ UNCHANGED <<active, prep, exec, stopped, sv, loopOf, owner, pages, gsv>>

\* A loop ends. Its terminal event cleans up only if its executor is still
\* the instance's; startForPanel's finally clears active only for instance.run.
RunEnd(t, i) ==
    /\ loopOf[t][i] # 0
    /\ LET v == loopOf[t][i] IN
       /\ loopOf' = [loopOf EXCEPT ![t][i] = 0]
       /\ IF v = exec[t]
          THEN pages' = [pages EXCEPT ![t][v] = FALSE]   \* executor.cleanup()
          ELSE UNCHANGED pages                             \* dropped: stale
       /\ IF owner[t] = i
          THEN /\ active' = [active EXCEPT ![t] = FALSE]
               /\ owner' = [owner EXCEPT ![t] = 0]
          ELSE UNCHANGED <<active, owner>>
    /\ UNCHANGED <<prep, exec, stopped, sv, loopSteps, steps, gsv>>

Cancel(t) ==
    /\ exec[t] > 0
    /\ ~stopped[t]
    /\ stopped' = [stopped EXCEPT ![t] = TRUE]
    /\ UNCHANGED <<active, prep, exec, sv, loopOf, loopSteps, owner, pages, steps, gsv>>

SettingsChanged ==
    /\ gsv < MaxSettings
    /\ gsv' = gsv + 1
    /\ UNCHANGED <<active, prep, exec, stopped, sv, loopOf, loopSteps, owner, pages, steps>>

Next ==
    \/ \E t \in Tasks :
         \/ Start(t)
         \/ \E i \in Loops : PrepareReuse(t, i) \/ PrepareNew(t, i)
         \/ PrepareFail(t)
         \/ \E i \in Loops : Step(t, i) \/ RunEnd(t, i)
         \/ Cancel(t)
    \/ SettingsChanged

Spec == Init /\ [][Next]_vars

----------------------------------------------------------------------------
(* Invariants *)

LiveLoops(t) == {i \in Loops : loopOf[t][i] # 0}

\* I1  No executor ever runs two step loops: execute() is not re-entrant.
OneLoopPerExecutor ==
    \A t \in Tasks, v \in Versions :
        Cardinality({i \in Loops : loopOf[t][i] = v}) <= 1

\* I2  A chat has one agent at work: two loops would drive the same
\*     BrowserContext, the same tabs and the same step counter.
OneAgentPerChat == \A t \in Tasks : Cardinality(LiveLoops(t)) <= 1

\* I3  Never more agents than MAX_RUNNING.
MaxRunningHeld == Cardinality({t \in Tasks : active[t]}) <= MaxRunning

\* I4  No executor that is neither current nor running still holds pages:
\*     its debugger is detached when it ends.
NoLeakedPages ==
    \A t \in Tasks, v \in Versions :
        (v # exec[t] /\ \A i \in Loops : loopOf[t][i] # v) => ~pages[t][v]

\* I5  The step counter stays inside maxSteps, as the panel and the prompt
\*     tell the user it does.
StepsBounded == \A t \in Tasks : steps[t] <= MaxSteps

============================================================================
