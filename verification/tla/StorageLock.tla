--------------------------- MODULE StorageLock ---------------------------
(***************************************************************************)
(* Model of packages/storage/lib/base/base.ts createStorage(), the shared  *)
(* key/value store every window and the service worker writes through.     *)
(*                                                                         *)
(* Real code, abbreviated:                                                 *)
(*   write(v, fresh):  if (!inited || fresh) cache = await get()           *)
(*                     cache = await update(v, cache)                      *)
(*                     await chrome.storage.set({key: serialize(cache)})   *)
(*   set(v):           if v is a function and navigator.locks exists       *)
(*                       await navigator.locks.request(name, () =>         *)
(*                              write(v, true))     \* fresh read in lock  *)
(*                     else write(v, false)        \* no lock, no re-read  *)
(*   on creation:      get().then(d => { cache = d; inited = true })       *)
(*   liveUpdate:       storage.onChanged -> cache = newValue               *)
(*                                                                         *)
(* Faithfulness notes (each one removes a false positive):                 *)
(*  - "cache = await update(v, cache)" calls v with the value it read and  *)
(*    then serialises the result in the same microtask, so nothing can     *)
(*    change the written value between the read and the write: the read    *)
(*    value is captured in opVal and applied atomically with the write.    *)
(*  - a plain-value write always writes exactly its value (its optional    *)
(*    read is discarded), so it is one atomic step.                        *)
(*  - the initial get() may return the value from when it was issued or a  *)
(*    newer one: an async storage read lands somewhere in that window.     *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, Sequences

CONSTANTS
    Contexts,   \* extension contexts: windows, the service worker
    Tokens,     \* one token per function update
    Live,       \* contexts whose store has liveUpdate: true
    NoLocks,    \* contexts where navigator.locks is missing (fallback path)
    MaxClears   \* bound on whole-value overwrites, to keep the state space finite

VARIABLES
    store,        \* the value in chrome.storage for the key
    cache,        \* cache[c]: the context's in-memory copy
    inited,       \* inited[c]: the initial get() has resolved
    initPending,  \* initPending[c]: the initial get() is still in flight
    initSnap,     \* initSnap[c]: the value when that read was issued
    lockHolder,   \* context holding the web lock, or "none"
    lockQueue,    \* contexts waiting for it, in order
    op,           \* op[c]: phase of the context's current set() call
    opToken,      \* the token its update adds
    opSeq,        \* clearStarted when the update was invoked
    opDone,       \* clearDone when the update was invoked
    opVal,        \* the value the update function was handed
    adds,         \* tokens whose function update has completed
    addSeq,       \* addSeq[t]: clearStarted when t's update was invoked
    addDone,      \* addDone[t]: clearDone when t's update was invoked
    cleared,      \* tokens a whole-value overwrite has wiped from storage
    clearStarted, \* whole-value overwrites invoked
    clearDone,    \* whole-value overwrites that have landed
    evQ           \* evQ[c]: onChanged values waiting to be delivered

vars == <<store, cache, inited, initPending, initSnap, lockHolder, lockQueue,
          op, opToken, opSeq, opDone, opVal, adds, addSeq, addDone, cleared,
          clearStarted, clearDone, evQ>>

Idle == "idle"
WaitLock == "waitLock"
ReadFresh == "readFresh"
Apply == "apply"
ClearPhase == "clearWrite"
None == "none"

\* One token is one update: no two contexts may take the same token.
TokenFree(t) == t \notin adds /\ \A c \in Contexts : opToken[c] /= t

Init ==
    /\ store = {}
    /\ cache = [c \in Contexts |-> {}]
    /\ inited = [c \in Contexts |-> FALSE]
    /\ initPending = [c \in Contexts |-> TRUE]
    /\ initSnap = [c \in Contexts |-> {}]
    /\ lockHolder = None
    /\ lockQueue = <<>>
    /\ op = [c \in Contexts |-> Idle]
    /\ opToken = [c \in Contexts |-> None]
    /\ opSeq = [c \in Contexts |-> 0]
    /\ opDone = [c \in Contexts |-> 0]
    /\ opVal = [c \in Contexts |-> {}]
    /\ adds = {}
    /\ addSeq = [t \in Tokens |-> 0]
    /\ addDone = [t \in Tokens |-> 0]
    /\ cleared = {}
    /\ clearStarted = 0
    /\ clearDone = 0
    /\ evQ = [c \in Contexts |-> <<>>]

\* set(fn) with navigator.locks: queue for the lock.
InvokeAdd(c, t) ==
    /\ c \notin NoLocks
    /\ op[c] = Idle
    /\ TokenFree(t)
    /\ op' = [op EXCEPT ![c] = WaitLock]
    /\ opToken' = [opToken EXCEPT ![c] = t]
    /\ opSeq' = [opSeq EXCEPT ![c] = clearStarted]
    /\ opDone' = [opDone EXCEPT ![c] = clearDone]
    /\ lockQueue' = Append(lockQueue, c)
    /\ UNCHANGED <<store, cache, inited, initPending, initSnap, lockHolder,
                   opVal, adds, addSeq, addDone, cleared, clearStarted,
                   clearDone, evQ>>

\* set(fn) without navigator.locks: write(fn, false). The value handed to the
\* update function is the local cache when the initial read has resolved
\* (never re-read), and a fresh read otherwise.
InvokeAddNoLock(c, t) ==
    /\ c \in NoLocks
    /\ op[c] = Idle
    /\ TokenFree(t)
    /\ op' = [op EXCEPT ![c] = IF inited[c] THEN Apply ELSE ReadFresh]
    /\ opToken' = [opToken EXCEPT ![c] = t]
    /\ opSeq' = [opSeq EXCEPT ![c] = clearStarted]
    /\ opDone' = [opDone EXCEPT ![c] = clearDone]
    /\ opVal' = [opVal EXCEPT ![c] = cache[c]]
    /\ UNCHANGED <<store, cache, inited, initPending, initSnap, lockHolder,
                   lockQueue, adds, addSeq, addDone, cleared, clearStarted,
                   clearDone, evQ>>

Acquire(c) ==
    /\ op[c] = WaitLock
    /\ lockHolder = None
    /\ Len(lockQueue) > 0
    /\ Head(lockQueue) = c
    /\ lockHolder' = c
    /\ lockQueue' = Tail(lockQueue)
    /\ op' = [op EXCEPT ![c] = ReadFresh]
    /\ UNCHANGED <<store, cache, inited, initPending, initSnap, opToken, opSeq,
                   opDone, opVal, adds, addSeq, addDone, cleared, clearStarted,
                   clearDone, evQ>>

\* write(fn, fresh = TRUE): the value is read again inside the lock.
ReadFreshInLock(c) ==
    /\ op[c] = ReadFresh
    /\ lockHolder = c
    /\ cache' = [cache EXCEPT ![c] = store]
    /\ opVal' = [opVal EXCEPT ![c] = store]
    /\ op' = [op EXCEPT ![c] = Apply]
    /\ UNCHANGED <<store, inited, initPending, initSnap, lockHolder, lockQueue,
                   opToken, opSeq, opDone, adds, addSeq, addDone, cleared,
                   clearStarted, clearDone, evQ>>

\* the fallback path's read, taken only when the initial read had not resolved
ReadFreshNoLock(c) ==
    /\ op[c] = ReadFresh
    /\ lockHolder = None
    /\ cache' = [cache EXCEPT ![c] = store]
    /\ opVal' = [opVal EXCEPT ![c] = store]
    /\ op' = [op EXCEPT ![c] = Apply]
    /\ UNCHANGED <<store, inited, initPending, initSnap, lockHolder, lockQueue,
                   opToken, opSeq, opDone, adds, addSeq, addDone, cleared,
                   clearStarted, clearDone, evQ>>

\* update(fn, opVal) then chrome.storage.set({key: serialize(result)}):
\* the WHOLE value is written, and nothing can slip in between the two.
ApplyAndWrite(c) ==
    /\ op[c] = Apply
    /\ LET v == opVal[c] \cup {opToken[c]} IN
       /\ cache' = [cache EXCEPT ![c] = v]
       /\ store' = v
       /\ adds' = adds \cup {opToken[c]}
       /\ addSeq' = [addSeq EXCEPT ![opToken[c]] = opSeq[c]]
       /\ addDone' = [addDone EXCEPT ![opToken[c]] = opDone[c]]
       /\ evQ' = [c2 \in Contexts |->
                    IF c2 \in Live THEN Append(evQ[c2], v) ELSE evQ[c2]]
    /\ IF lockHolder = c
       THEN /\ lockHolder' = None
            /\ UNCHANGED lockQueue
       ELSE UNCHANGED <<lockHolder, lockQueue>>
    /\ op' = [op EXCEPT ![c] = Idle]
    /\ opToken' = [opToken EXCEPT ![c] = None]
    /\ opVal' = [opVal EXCEPT ![c] = {}]
    /\ UNCHANGED <<inited, initPending, initSnap, opSeq, opDone, cleared,
                   clearStarted, clearDone>>

\* set([]) / set(value): no lock, the whole value is replaced.
InvokeClear(c) ==
    /\ op[c] = Idle
    /\ clearStarted < MaxClears
    /\ clearStarted' = clearStarted + 1
    /\ op' = [op EXCEPT ![c] = ClearPhase]
    /\ UNCHANGED <<store, cache, inited, initPending, initSnap, lockHolder,
                   lockQueue, opToken, opSeq, opDone, opVal, adds, addSeq,
                   addDone, cleared, clearDone, evQ>>

ClearWrite(c) ==
    /\ op[c] = ClearPhase
    /\ cache' = [cache EXCEPT ![c] = {}]
    /\ store' = {}
    /\ cleared' = cleared \cup store
    /\ clearDone' = clearDone + 1
    /\ evQ' = [c2 \in Contexts |->
                 IF c2 \in Live THEN Append(evQ[c2], {}) ELSE evQ[c2]]
    /\ op' = [op EXCEPT ![c] = Idle]
    /\ UNCHANGED <<inited, initPending, initSnap, lockHolder, lockQueue,
                   opToken, opSeq, opDone, opVal, adds, addSeq, addDone,
                   clearStarted>>

\* The initial get() resolves: the value it returns is the one from when it
\* was issued or a newer one.
InitResolve(c) ==
    /\ initPending[c]
    /\ \E v \in {initSnap[c], store} :
         cache' = [cache EXCEPT ![c] = v]
    /\ inited' = [inited EXCEPT ![c] = TRUE]
    /\ initPending' = [initPending EXCEPT ![c] = FALSE]
    /\ UNCHANGED <<store, initSnap, lockHolder, lockQueue, op, opToken, opSeq,
                   opDone, opVal, adds, addSeq, addDone, cleared, clearStarted,
                   clearDone, evQ>>

\* storage.onChanged -> cache = newValue
Deliver(c) ==
    /\ c \in Live
    /\ Len(evQ[c]) > 0
    /\ cache' = [cache EXCEPT ![c] = Head(evQ[c])]
    /\ evQ' = [evQ EXCEPT ![c] = Tail(evQ[c])]
    /\ UNCHANGED <<store, inited, initPending, initSnap, lockHolder, lockQueue,
                   op, opToken, opSeq, opDone, opVal, adds, addSeq, addDone,
                   cleared, clearStarted, clearDone>>

Next ==
    \/ \E c \in Contexts, t \in Tokens :
         \/ InvokeAdd(c, t)
         \/ InvokeAddNoLock(c, t)
    \/ \E c \in Contexts :
         \/ Acquire(c)
         \/ ReadFreshInLock(c)
         \/ ReadFreshNoLock(c)
         \/ ApplyAndWrite(c)
         \/ InvokeClear(c)
         \/ ClearWrite(c)
         \/ InitResolve(c)
         \/ Deliver(c)

Spec == Init /\ [][Next]_vars

----------------------------------------------------------------------------
(* Invariants *)

\* I1  A completed update is never lost, unless a whole-value overwrite was
\*     invoked after it or was already in flight when it was invoked (an
\*     overwrite the caller had already asked for may still land). This is
\*     what the lock was added for: two concurrent updates both land.
NoLostUpdate ==
    \A t \in adds :
        (addSeq[t] = clearStarted /\ addDone[t] = clearDone) => t \in store

\* I2  What a whole-value overwrite deleted never comes back: an update
\*     that read its value before the overwrite and writes it after it does
\*     not resurrect deleted data.
NoResurrection == store \cap cleared = {}

\* I3  When nothing is in flight and every change has been delivered, every
\*     live context's cache equals what is stored.
Quiescent ==
    /\ \A c \in Contexts : op[c] = Idle
    /\ \A c \in Contexts : ~initPending[c]
    /\ lockHolder = None
    /\ lockQueue = <<>>
    /\ \A c \in Live : Len(evQ[c]) = 0

CacheCoherent == Quiescent => \A c \in Live : cache[c] = store

\* I4  A context inside the critical section holds the lock, unless it has no
\*     Web Locks at all.
CriticalSectionLocked ==
    \A c \in Contexts :
        op[c] \in {ReadFresh, Apply} => (lockHolder = c \/ c \in NoLocks)

============================================================================
