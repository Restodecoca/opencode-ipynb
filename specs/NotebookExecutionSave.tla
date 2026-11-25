---------------- MODULE NotebookExecutionSave ----------------
EXTENDS Naturals

\* SaveChecked and SaveNoOpChecked collapse the under-lock re-read, the hash
\* comparison, and the atomic rename (when there is one) into a single step.
\* That check-to-rename atomicity is this model's stated assumption: the
\* plugin-internal file lock serializes plugin writers, but a non-cooperating
\* external writer keeps a residual window after the final read that no
\* in-process protocol can close. ExternalWrite stays enabled after a save for
\* the same reason. A no-op still performs the recheck but writes no new disk
\* version, matching NotebookFileService's previousText path.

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

SaveChecked ==
  /\ stage = "executing"
  /\ disk = snapshot
  /\ disk' = disk + 1
  /\ savedVersion' = disk'
  /\ changed' = TRUE
  /\ stage' = "saved"
  /\ UNCHANGED <<snapshot, saveVersion>>

SaveNoOpChecked ==
  /\ stage = "executing"
  /\ disk = snapshot
  /\ changed' = FALSE
  /\ stage' = "saved"
  /\ UNCHANGED <<snapshot, disk, savedVersion, saveVersion>>

SaveAborted ==
  /\ stage = "executing"
  /\ disk /= snapshot
  /\ stage' = "aborted"
  /\ UNCHANGED <<disk, snapshot, savedVersion, saveVersion, changed>>

Next ==
  \/ ReadSnapshot
  \/ ExternalWrite
  \/ SaveChecked
  \/ SaveNoOpChecked
  \/ SaveAborted

Spec == Init /\ [][Next]_<<stage, snapshot, disk, savedVersion, saveVersion, changed>>

TypeOK ==
  /\ stage \in {"idle", "executing", "saved", "aborted"}
  /\ snapshot \in Nat
  /\ disk \in Nat
  /\ savedVersion \in Nat
  /\ saveVersion \in Nat
  /\ changed \in BOOLEAN

StateConstraint ==
  disk <= 3

\* A changing save wrote exactly the snapshotted version plus the save itself;
\* the recheck guard is what keeps this true. A no-op save writes nothing.
\* The NotebookExecutionSaveNoRecheck twin violates the changing case.
SavedVersionMatches ==
  stage = "saved" /\ changed =>
    savedVersion = snapshot + 1

NoOpKeepsVersion ==
  stage = "saved" /\ ~changed => savedVersion = saveVersion

=====================================
