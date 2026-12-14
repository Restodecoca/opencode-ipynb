namespace OpencodeIpynb

structure Fence where
  char : Char
  length : Nat

deriving DecidableEq, Repr

def isFenceSpace (char : Char) : Bool :=
  char = ' ' || char = '\t'

def dropIndent : Nat → List Char → List Char
  | 0, line => line
  | fuel + 1, line =>
      match line with
      | char :: rest => if char = ' ' then dropIndent fuel rest else line
      | [] => []

def takeRun (char : Char) : List Char → List Char
  | next :: rest =>
      if next = char then next :: takeRun char rest else []
  | [] => []

def dropRun (char : Char) : List Char → List Char
  | next :: rest =>
      if next = char then dropRun char rest else next :: rest
  | [] => []

def closingLine (fence : Fence) : List Char :=
  List.replicate fence.length fence.char

def closes (fence : Fence) (line : List Char) : Bool :=
  let stripped := dropIndent 3 line
  let run := takeRun fence.char stripped
  let rest := dropRun fence.char stripped
  decide (fence.length ≤ run.length) && rest.all isFenceSpace

def openFence (line : List Char) : Option Fence :=
  let stripped := dropIndent 3 line
  match stripped with
  | char :: rest =>
      if char = '`' || char = '~' then
        let run := char :: takeRun char rest
        let info := dropRun char rest
        let length := min run.length 32
        if 3 ≤ length && (char ≠ '`' || !info.elem '`') then
          some ⟨char, length⟩
        else
          none
      else
        none
  | [] => none

def scanFence : Option Fence → List (List Char) → Option Fence
  | state, [] => state
  | none, line :: rest =>
      match openFence line with
      | some fence => scanFence (some fence) rest
      | none => scanFence none rest
  | some fence, line :: rest =>
      if closes fence line then scanFence none rest
      else scanFence (some fence) rest

theorem openFence_backtick_info :
    openFence ['`', '`', '`', 'm', 'd'] = some ⟨'`', 3⟩ := by
  rfl

theorem openFence_indented :
    openFence [' ', ' ', '`', '`', '`'] = some ⟨'`', 3⟩ := by
  rfl

theorem openFence_tilde_info :
    openFence ['~', '~', '~', 'x'] = some ⟨'~', 3⟩ := by
  rfl

theorem closes_backtick_with_trailing_space :
    closes ⟨'`', 3⟩ ['`', '`', '`', ' ', '\t'] = true := by
  rfl

theorem dropIndent_replicate_ne_space (char : Char) (hchar : char ≠ ' ')
    (length : Nat) :
    dropIndent 3 (List.replicate length char) =
      List.replicate length char := by
  induction length with
  | zero => rfl
  | succ rest ih =>
      simp [List.replicate, dropIndent, hchar]

theorem takeRun_replicate (char : Char) (length : Nat) :
    takeRun char (List.replicate length char) =
      List.replicate length char := by
  induction length with
  | zero => rfl
  | succ rest ih =>
      simp [List.replicate, takeRun, ih]

theorem dropRun_replicate (char : Char) (length : Nat) :
    dropRun char (List.replicate length char) = [] := by
  induction length with
  | zero => rfl
  | succ rest ih =>
      simp [List.replicate, dropRun, ih]

theorem closes_replicate_of_ne_space (char : Char) (hchar : char ≠ ' ')
    (length : Nat) :
    closes ⟨char, length⟩
      (List.replicate length char) = true := by
  unfold closes
  dsimp only
  rw [dropIndent_replicate_ne_space char hchar]
  rw [takeRun_replicate]
  rw [dropRun_replicate]
  simp

theorem closes_closingLine (fence : Fence)
    (hchar : fence.char ≠ ' ') :
    closes fence (closingLine fence) = true := by
  unfold closingLine
  exact closes_replicate_of_ne_space fence.char hchar fence.length

theorem openFence_length_le (line : List Char) (fence : Fence)
    (h : openFence line = some fence) : fence.length ≤ 32 := by
  simp only [openFence] at h
  split at h
  · split at h
    · split at h
      · cases h
        exact Nat.min_le_right _ 32
      · cases h
    · cases h
  · cases h

theorem scanFence_length_le (state : Option Fence) (lines : List (List Char))
    (fence : Fence)
    (hstate : ∀ candidate, state = some candidate → candidate.length ≤ 32)
    (h : scanFence state lines = some fence) : fence.length ≤ 32 := by
  induction lines generalizing state with
  | nil => exact hstate fence h
  | cons line rest ih =>
      cases state with
      | none =>
          simp only [scanFence] at h
          cases hopen : openFence line with
          | none =>
              rw [hopen] at h
              exact ih none (by simp) h
          | some opened =>
              rw [hopen] at h
              exact ih (some opened) (fun candidate hc => by
                cases hc
                exact openFence_length_le line opened hopen) h
      | some current =>
          simp only [scanFence] at h
          by_cases hclose : closes current line = true
          · rw [ite_eq_left hclose] at h
            exact ih none (by simp) h
          · rw [ite_eq_right hclose] at h
            exact ih (some current) hstate h

theorem scanFence_append_closing (state : Option Fence) (lines : List (List Char))
    (fence : Fence) (hchar : fence.char ≠ ' ')
    (h : scanFence state lines = some fence) :
    scanFence state (lines ++ [closingLine fence]) = none := by
  induction lines generalizing state with
  | nil =>
      simp only [scanFence] at h ⊢
      cases h
      simp [scanFence, closes_closingLine fence hchar]
  | cons line rest ih =>
      cases state with
      | none =>
          simp only [List.cons_append, scanFence] at h ⊢
          cases hopen : openFence line with
          | none =>
              simp only [hopen] at h ⊢
              exact ih none h
          | some opened =>
              simp only [hopen] at h ⊢
              exact ih (some opened) h
      | some opened =>
          simp only [List.cons_append, scanFence] at h ⊢
          by_cases hclose : closes opened line = true
          · simp only [hclose] at h ⊢
            exact ih none h
          · simp only [hclose] at h ⊢
            exact ih (some opened) h

end OpencodeIpynb
