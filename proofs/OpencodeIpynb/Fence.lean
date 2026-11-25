namespace OpencodeIpynb

structure Fence where
  char : Char
  length : Nat

def closingLine (fence : Fence) : List Char :=
  List.replicate fence.length fence.char

def closes (fence : Fence) (line : List Char) : Bool :=
  decide (fence.length ≤ line.length) &&
    line.all (fun char => char = fence.char)

def openFence (line : List Char) : Option Fence :=
  match line with
  | char :: _ =>
      if (char = '`' || char = '~') && 3 ≤ line.length &&
          line.all (fun item => item = char) then
        some ⟨char, line.length⟩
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

theorem closes_closingLine (fence : Fence) :
    closes fence (closingLine fence) = true := by
  simp [closes, closingLine]

theorem scanFence_append_closing (state : Option Fence) (lines : List (List Char))
    (fence : Fence) (h : scanFence state lines = some fence) :
    scanFence state (lines ++ [closingLine fence]) = none := by
  induction lines generalizing state with
  | nil =>
      simp only [scanFence] at h ⊢
      cases h
      simp [scanFence, closes_closingLine]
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
