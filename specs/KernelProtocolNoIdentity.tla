---------------- MODULE KernelProtocolNoIdentity ----------------
EXTENDS Naturals, FiniteSets

CONSTANTS Requests, None

\* Dishonest twin: a reply may settle a different, unsubmitted request.
\* Abstract warm-kernel protocol, not an executable equivalence proof. The
\* state/action names follow python/ipynb_runner.py's serve loop: one synchronous
\* request at a time, a reader that can preempt it with shutdown, and a fresh
\* kernel after death. Timing, ZMQ sockets, process groups and nbclient internals
\* are deliberately outside this model; see docs/assurance.md.

VARIABLES phase, kernelAlive, current, submitted, delivered, aborted

Init ==
  /\ phase = "idle"
  /\ kernelAlive = FALSE
  /\ current = None
  /\ submitted = {}
  /\ delivered = {}
  /\ aborted = {}

StartKernel ==
  /\ phase = "idle"
  /\ ~kernelAlive
  /\ phase' = "starting"
  /\ kernelAlive' = TRUE
  /\ UNCHANGED <<current, submitted, delivered, aborted>>

KernelReady ==
  /\ phase = "starting"
  /\ phase' = "running"
  /\ UNCHANGED <<kernelAlive, current, submitted, delivered, aborted>>

Submit(r) ==
  /\ phase = "running"
  /\ kernelAlive
  /\ current = None
  /\ r \in Requests
  /\ r \notin submitted
  /\ current' = r
  /\ submitted' = submitted \union {r}
  /\ UNCHANGED <<phase, kernelAlive, delivered, aborted>>

Deliver(r) ==
  /\ current = r
  /\ current' = None
  /\ delivered' = delivered \union {r}
  /\ UNCHANGED <<phase, kernelAlive, submitted, aborted>>

DeliverOther(r, q) ==
  /\ current = r
  /\ q \in Requests
  /\ q # r
  /\ q \notin submitted
  /\ current' = None
  /\ delivered' = delivered \union {q}
  /\ UNCHANGED <<phase, kernelAlive, submitted, aborted>>

Abort(r) ==
  /\ current = r
  /\ current' = None
  /\ aborted' = aborted \union {r}
  /\ UNCHANGED <<phase, kernelAlive, submitted, delivered>>

KernelDeath ==
  /\ kernelAlive
  /\ kernelAlive' = FALSE
  /\ phase' = "idle"
  /\ current' = None
  /\ aborted' = IF current = None THEN aborted ELSE aborted \union {current}
  /\ UNCHANGED <<submitted, delivered>>

ShutdownBusy ==
  /\ kernelAlive
  /\ current # None
  /\ kernelAlive' = FALSE
  /\ phase' = "idle"
  /\ current' = None
  /\ aborted' = aborted \union {current}
  /\ UNCHANGED <<submitted, delivered>>

ShutdownIdle ==
  /\ kernelAlive
  /\ current = None
  /\ kernelAlive' = FALSE
  /\ phase' = "idle"
  /\ UNCHANGED <<current, submitted, delivered, aborted>>

Next ==
  \/ StartKernel
  \/ KernelReady
  \/ \E r \in Requests : Submit(r)
  \/ \E r \in Requests : Deliver(r)
  \/ \E r, q \in Requests : DeliverOther(r, q)
  \/ \E r \in Requests : Abort(r)
  \/ KernelDeath
  \/ ShutdownBusy
  \/ ShutdownIdle

Spec == Init /\ [][Next]_<<phase, kernelAlive, current, submitted, delivered, aborted>>

TypeOK ==
  /\ phase \in {"idle", "starting", "running"}
  /\ kernelAlive \in BOOLEAN
  /\ current \in Requests \cup {None}
  /\ submitted \subseteq Requests
  /\ delivered \subseteq Requests
  /\ aborted \subseteq Requests

ResponseIdentity ==
  \A r \in delivered : r \in submitted

AbortIsolation ==
  delivered \intersect aborted = {}

KernelDeathRecovery ==
  /\ (~kernelAlive => phase = "idle")
  /\ (phase = "running" => kernelAlive)
  /\ (current # None => kernelAlive)

ShutdownPreempts ==
  phase = "idle" => current = None

NoReplyAfterAbort ==
  \A r \in aborted : r \notin delivered

=====================================
