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

def isLow (unit : Nat) : Bool :=
  decide (0xDC00 ≤ unit ∧ unit ≤ 0xDFFF)

def isSurrogate (unit : Nat) : Bool :=
  isHigh unit || isLow unit

def wellFormed : List Nat → Bool
  | [] => true
  | [unit] => !isSurrogate unit
  | first :: second :: rest =>
      if isHigh first then
        isLow second && wellFormed rest
      else if isLow first then
        false
      else
        wellFormed (second :: rest)

def toWellFormed : List Nat → List Nat
  | [] => []
  | [unit] => if isSurrogate unit then [0xFFFD] else [unit]
  | first :: second :: rest =>
      if isHigh first then
        if isLow second then first :: second :: toWellFormed rest
        else 0xFFFD :: toWellFormed (second :: rest)
      else if isLow first then
        0xFFFD :: toWellFormed (second :: rest)
      else
        first :: toWellFormed (second :: rest)

theorem isHigh_fffd : isHigh 0xFFFD = false := by
  simp [isHigh]

theorem isLow_fffd : isLow 0xFFFD = false := by
  simp [isLow]

theorem isSurrogate_fffd : isSurrogate 0xFFFD = false := by
  simp [isSurrogate, isHigh_fffd, isLow_fffd]

theorem wellFormed_cons_of_not (unit : Nat) (units : List Nat)
    (hHigh : isHigh unit = false) (hLow : isLow unit = false) :
    wellFormed (unit :: units) = wellFormed units := by
  cases units with
  | nil => simp [wellFormed, isSurrogate, hHigh, hLow]
  | cons next rest =>
      cases rest with
      | nil => simp [wellFormed, isSurrogate, hHigh, hLow]
      | cons tail more => simp [wellFormed, hHigh, hLow]

theorem wellFormed_fffd_cons (units : List Nat) :
    wellFormed (0xFFFD :: units) = wellFormed units :=
  wellFormed_cons_of_not 0xFFFD units isHigh_fffd isLow_fffd

theorem toWellFormed_wellFormed :
    ∀ units : List Nat, wellFormed (toWellFormed units) = true
  | [] => rfl
  | [first] => by
      simp only [toWellFormed]
      by_cases h : isSurrogate first = true
      · simp [h, wellFormed, isSurrogate_fffd]
      · simp [h, wellFormed]
  | first :: second :: rest => by
      simp only [toWellFormed]
      by_cases hfirst : isHigh first = true
      · simp only [hfirst, ite_eq_left]
        by_cases hsecond : isLow second = true
        · simp [wellFormed, hfirst, hsecond, toWellFormed_wellFormed rest]
        · have hsecondFalse : isLow second = false := by simpa using hsecond
          simp [hsecondFalse]
          rw [wellFormed_fffd_cons]
          exact toWellFormed_wellFormed (second :: rest)
      · have hfirstFalse : isHigh first = false := by simpa using hfirst
        simp [hfirstFalse]
        by_cases hlow : isLow first = true
        · simp only [hlow, ite_eq_left]
          rw [wellFormed_fffd_cons]
          exact toWellFormed_wellFormed (second :: rest)
        · have hLow : isLow first = false := by simpa using hlow
          simp [hLow]
          rw [wellFormed_cons_of_not first _ hfirstFalse hLow]
          exact toWellFormed_wellFormed (second :: rest)

theorem toWellFormed_length :
    ∀ units : List Nat, (toWellFormed units).length = units.length
  | [] => rfl
  | [unit] => by
      simp only [toWellFormed]
      by_cases h : isSurrogate unit = true
      · simp [h]
      · simp [h]
  | first :: second :: rest => by
      simp only [toWellFormed]
      by_cases hfirst : isHigh first = true
      · simp only [hfirst, ite_eq_left]
        by_cases hsecond : isLow second = true
        · simp [hsecond, toWellFormed_length rest]
        · have hsecondFalse : isLow second = false := by simpa using hsecond
          simp [hsecondFalse, toWellFormed_length (second :: rest)]
      · have hfirstFalse : isHigh first = false := by simpa using hfirst
        simp only [hfirstFalse]
        by_cases hlow : isLow first = true
        · simp [hlow, toWellFormed_length (second :: rest)]
        · have hLow : isLow first = false := by simpa using hlow
          simp [hLow, toWellFormed_length (second :: rest)]

end OpencodeIpynb
