namespace OpencodeIpynb

def isHigh (unit : Nat) : Bool :=
  decide (0xD800 ≤ unit ∧ unit ≤ 0xDBFF)

def lastIsHigh : List Nat → Bool
  | [] => false
  | [unit] => isHigh unit
  | _ :: rest => lastIsHigh rest

def dropTrailingHigh : List Nat → List Nat
  | [] => []
  | unit :: rest =>
      if isHigh unit then dropTrailingHigh rest else unit :: rest

def trimTrailingHigh (units : List Nat) : List Nat :=
  (dropTrailingHigh units.reverse).reverse

theorem lastIsHigh_append_singleton (units : List Nat) (unit : Nat) :
    lastIsHigh (units ++ [unit]) = isHigh unit := by
  induction units with
  | nil => rfl
  | cons head rest ih =>
      cases rest with
      | nil => rfl
      | cons next tail =>
          simp only [List.cons_append, lastIsHigh]
          exact ih

theorem lastIsHigh_reverse_cons (unit : Nat) (rest : List Nat) :
    lastIsHigh (unit :: rest).reverse = isHigh unit := by
  induction rest with
  | nil => rfl
  | cons head tail ih =>
      rw [List.reverse_cons]
      exact lastIsHigh_append_singleton (head :: tail).reverse unit

theorem dropTrailingHigh_head_not_high :
    ∀ units : List Nat, ∀ (unit : Nat) (rest : List Nat),
      dropTrailingHigh units = unit :: rest → isHigh unit = false
  | [], _, _, h => by simp [dropTrailingHigh] at h
  | head :: tail, unit, rest, h => by
      by_cases hh : isHigh head = true
      · simp only [dropTrailingHigh, ite_eq_left hh] at h
        exact dropTrailingHigh_head_not_high tail unit rest h
      · simp only [dropTrailingHigh, ite_eq_right hh] at h
        cases h
        simpa using hh

theorem trimTrailingHigh_last_not_high (units : List Nat) :
    lastIsHigh (trimTrailingHigh units) = false := by
  unfold trimTrailingHigh
  cases h : dropTrailingHigh units.reverse with
  | nil => simp [lastIsHigh]
  | cons unit rest =>
      rw [lastIsHigh_reverse_cons]
      exact dropTrailingHigh_head_not_high units.reverse unit rest h

theorem dropTrailingHigh_length_le :
    ∀ units : List Nat, (dropTrailingHigh units).length ≤ units.length
  | [] => by simp [dropTrailingHigh]
  | unit :: rest => by
      by_cases h : isHigh unit = true
      · have ih := dropTrailingHigh_length_le rest
        simp only [dropTrailingHigh, ite_eq_left h]
        exact Nat.le_trans ih (Nat.le_succ rest.length)
      · simp [dropTrailingHigh, h]

theorem trimTrailingHigh_length_le (units : List Nat) :
    (trimTrailingHigh units).length ≤ units.length := by
  unfold trimTrailingHigh
  simpa using dropTrailingHigh_length_le units.reverse

end OpencodeIpynb
