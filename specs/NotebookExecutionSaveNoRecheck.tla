---------------- MODULE NotebookExecutionSaveNoRecheck ----------------
EXTENDS Naturals
\* The dishonest twin of NotebookExecutionSave: the save skips the
\* under-lock recheck and lands whatever version it likes. It always models a
\* changing save; the good spec's no-op branch is covered separately.

VARIABLES stage, snapshot, disk, savedVersion, saveVersion, changed

Init ==
  /\ stage = "idle"
  /\ snapshot = 0
  /\ disk = 0
  /\ savedVersion = 0
  /\ saveVersion = 0
  /\ changed = FALSE

ReadSnapshot ==
  /\ stage = "idle"
  /\ snapshot' = disk
  /\ saveVersion' = savedVersion
  /\ stage' = "executing"
  /\ UNCHANGED <<disk, savedVersion, changed>>

ExternalWrite ==
  /\ disk' = disk + 1
  /\ UNCHANGED <<stage, snapshot, savedVersion, saveVersion, changed>>

SaveWithoutRecheck ==
  /\ stage = "executing"
  /\ disk' = disk + 1
  /\ savedVersion' = disk'
  /\ changed' = TRUE
  /\ stage' = "saved"
  /\ UNCHANGED <<snapshot, saveVersion>>

Next ==
  \/ ReadSnapshot
  \/ ExternalWrite
  \/ SaveWithoutRecheck

Spec == Init /\ [][Next]_<<stage, snapshot, disk, savedVersion, saveVersion, changed>>

TypeOK ==
  /\ stage \in {"idle", "executing", "saved"}
  /\ snapshot \in Nat
  /\ disk \in Nat
  /\ savedVersion \in Nat
  /\ saveVersion \in Nat
  /\ changed \in BOOLEAN

StateConstraint ==
  disk <= 3

SavedVersionMatches ==
  stage = "saved" =>
    savedVersion = snapshot + (IF changed THEN 1 ELSE 0)

=====================================
