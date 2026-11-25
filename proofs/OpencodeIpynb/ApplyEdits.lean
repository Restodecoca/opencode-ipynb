namespace OpencodeIpynb

structure Edit where
  start : Nat
  stop : Nat
  text : List Char

def applyEditsFrom (text : List Char) (cursor : Nat) : List Edit → Option (List Char)
  | [] => some (text.drop cursor)
  | edit :: rest =>
      if edit.start < cursor then none
      else
        match applyEditsFrom text edit.stop rest with
        | none => none
        | some tail =>
            some ((text.drop cursor).take (edit.start - cursor) ++ edit.text ++ tail)

def applyEdits (text : List Char) (edits : List Edit) : Option (List Char) :=
  applyEditsFrom text 0 edits

def chainedFrom (cursor : Nat) : List Edit → Bool
  | [] => true
  | edit :: rest => decide (cursor ≤ edit.start) && chainedFrom edit.stop rest

theorem chainedFrom_cons (cursor : Nat) (edit : Edit) (rest : List Edit)
    (h : chainedFrom cursor (edit :: rest) = true) :
    cursor ≤ edit.start ∧ chainedFrom edit.stop rest = true := by
  simp [chainedFrom] at h
  exact h

theorem applyEdits_nil (text : List Char) : applyEdits text [] = some text := by
  simp [applyEdits, applyEditsFrom]

theorem applyEdits_single (text : List Char) (edit : Edit) :
    applyEdits text [edit] =
      some (text.take edit.start ++ edit.text ++ text.drop edit.stop) := by
  simp only [applyEdits, applyEditsFrom]
  rw [ite_eq_right (by omega : ¬ (edit.start < 0))]
  simp

theorem applyEdits_overlap_rejected (text : List Char) (e1 e2 : Edit)
    (_hsorted : e1.start < e2.start ∨ (e1.start = e2.start ∧ e1.stop ≤ e2.stop))
    (hoverlap : e2.start < e1.stop) :
    applyEdits text [e1, e2] = none := by
  simp only [applyEdits, applyEditsFrom]
  rw [ite_eq_right (by omega : ¬ (e1.start < 0))]
  rw [ite_eq_left hoverlap]

theorem applyEdits_two (text : List Char) (e1 e2 : Edit)
    (_hvalid1 : e1.start ≤ e1.stop) (_hvalid2 : e2.start ≤ e2.stop)
    (h : e1.stop ≤ e2.start) :
    applyEdits text [e1, e2] =
      some (text.take e1.start ++ e1.text ++
        ((text.drop e1.stop).take (e2.start - e1.stop) ++ e2.text ++ text.drop e2.stop)) := by
  simp only [applyEdits, applyEditsFrom]
  rw [ite_eq_right (by omega : ¬ (e1.start < 0))]
  rw [ite_eq_right (by omega : ¬ (e2.start < e1.stop))]
  simp

def spliceAll (text : List Char) (cursor : Nat) : List Edit → List Char
  | [] => text.drop cursor
  | edit :: rest =>
      (text.drop cursor).take (edit.start - cursor) ++ edit.text ++
        spliceAll text edit.stop rest

theorem applyEditsFrom_eq_spliceAll (text : List Char) (cursor : Nat) :
    ∀ edits : List Edit, chainedFrom cursor edits = true →
      applyEditsFrom text cursor edits = some (spliceAll text cursor edits) := by
  intro edits
  induction edits generalizing cursor with
  | nil => intro _; simp [applyEditsFrom, spliceAll]
  | cons edit rest ih =>
      intro h
      obtain ⟨hle, hchain⟩ := chainedFrom_cons cursor edit rest h
      simp only [applyEditsFrom]
      rw [ite_eq_right (by omega : ¬ (edit.start < cursor))]
      rw [ih edit.stop hchain]
      simp [spliceAll]

theorem applyEdits_chained_total (text : List Char) (edits : List Edit)
    (_hvalid : ∀ e ∈ edits, e.start ≤ e.stop)
    (h : chainedFrom 0 edits = true) :
    applyEdits text edits = some (spliceAll text 0 edits) :=
  applyEditsFrom_eq_spliceAll text 0 edits h

def Edit.leBool (a b : Edit) : Bool :=
  decide (a.start < b.start ∨ (a.start = b.start ∧ a.stop ≤ b.stop))

theorem Edit.leBool_eq_true (a b : Edit) :
    Edit.leBool a b = true ↔
      a.start < b.start ∨ (a.start = b.start ∧ a.stop ≤ b.stop) := by
  simp [Edit.leBool]

theorem Edit.leBool_trans (a b c : Edit)
    (hab : Edit.leBool a b = true) (hbc : Edit.leBool b c = true) :
    Edit.leBool a c = true := by
  rw [Edit.leBool_eq_true] at hab hbc ⊢
  rcases hab with hab | hab <;> rcases hbc with hbc | hbc <;> omega

theorem Edit.leBool_total (a b : Edit) : Edit.leBool a b || Edit.leBool b a = true := by
  simp only [Bool.or_eq_true, Edit.leBool_eq_true, decide_eq_true_eq]
  rcases Nat.lt_trichotomy a.start b.start with hlt | heq | hgt
  · exact Or.inl (Or.inl hlt)
  · by_cases hstop : a.stop ≤ b.stop
    · exact Or.inl (Or.inr ⟨heq, hstop⟩)
    · exact Or.inr (Or.inr ⟨heq.symm, Nat.le_of_lt (Nat.lt_of_not_ge hstop)⟩)
  · exact Or.inr (Or.inl hgt)

/-- The production comparator orders by start and then by stop before applying. -/
def sortEdits (edits : List Edit) : List Edit :=
  edits.mergeSort Edit.leBool

theorem sortEdits_ordered (edits : List Edit) :
    (sortEdits edits).Pairwise (fun a b => Edit.leBool a b = true) :=
  List.pairwise_mergeSort Edit.leBool_trans Edit.leBool_total edits

theorem sortEdits_perm (edits : List Edit) : (sortEdits edits).Perm edits :=
  List.mergeSort_perm edits Edit.leBool

theorem applyEdits_sorted_overlap_rejected (text : List Char) (a b : Edit) (rest : List Edit)
    (hsorted : (a :: b :: rest).Pairwise (fun x y => Edit.leBool x y = true))
    (hoverlap : b.start < a.stop) :
    applyEdits text (a :: b :: rest) = none := by
  have hle : Edit.leBool a b = true :=
    (List.pairwise_cons.mp hsorted).1 b (by simp)
  have hstart : a.start ≤ b.start := by
    rw [Edit.leBool_eq_true] at hle
    omega
  simp only [applyEdits, applyEditsFrom]
  rw [ite_eq_right (by omega : ¬ (a.start < 0))]
  rw [ite_eq_left (by omega : b.start < a.stop)]

def NoOverlap : List Edit → Prop
  | [] => True
  | edit :: rest =>
      (∀ other ∈ rest, edit.stop ≤ other.start ∨ other.stop ≤ edit.start) ∧
        NoOverlap rest

theorem NoOverlap.perm {left right : List Edit} (h : left.Perm right) :
    NoOverlap left → NoOverlap right := by
  induction h with
  | nil => exact id
  | cons edit perm ih =>
      intro hno
      obtain ⟨hhead, htail⟩ := hno
      refine ⟨?_, ih htail⟩
      intro other hother
      exact hhead other ((perm.mem_iff).mpr hother)
  | swap a b rest =>
      intro hno
      obtain ⟨hab, ⟨hxhead, htail⟩⟩ := hno
      change (∀ other ∈ b :: rest, a.stop ≤ other.start ∨ other.stop ≤ a.start) ∧
        NoOverlap (b :: rest)
      refine ⟨?_, ?_⟩
      · intro other hother
        rcases List.mem_cons.mp hother with heq | hmem
        · subst other
          rcases hab a (by simp) with hle | hge
          · exact Or.inr hle
          · exact Or.inl hge
        · exact hxhead other (by simpa using hmem)
      · exact ⟨fun other hother => hab other (by simp [hother]), htail⟩
  | trans first second ih₁ ih₂ =>
      intro hno
      exact ih₂ (ih₁ hno)

theorem chainedFrom_of_sorted_noOverlap (cursor : Nat) :
    ∀ edits : List Edit,
      edits.Pairwise (fun a b => Edit.leBool a b = true) →
      (∀ edit ∈ edits, cursor ≤ edit.start) →
      NoOverlap edits →
      (∀ edit ∈ edits, edit.start ≤ edit.stop) →
      chainedFrom cursor edits = true := by
  intro edits
  induction edits generalizing cursor with
  | nil => simp [chainedFrom]
  | cons edit rest ih =>
      intro hsorted hcursor hnooverlap hvalid
      obtain ⟨hhead, htail⟩ := hnooverlap
      have hle := (List.pairwise_cons.mp hsorted).1
      have htailSorted := (List.pairwise_cons.mp hsorted).2
      have hrestCursor : ∀ other ∈ rest, edit.stop ≤ other.start := by
        intro other hother
        have hsort := hle other hother
        have hdisjoint := hhead other hother
        have hvalidEdit := hvalid edit (by simp)
        have hvalidOther := hvalid other (by simp [hother])
        rw [Edit.leBool_eq_true] at hsort
        omega
      simp only [chainedFrom, Bool.and_eq_true, decide_eq_true_eq]
      constructor
      · exact hcursor edit (by simp)
      · exact ih edit.stop htailSorted hrestCursor htail
          (fun other hother => hvalid other (by simp [hother]))

theorem applyEdits_sortEdits_total (text : List Char) (edits : List Edit)
    (hvalid : ∀ edit ∈ edits, edit.start ≤ edit.stop)
    (hnooverlap : NoOverlap edits) :
    ∃ result, applyEdits text (sortEdits edits) = some result := by
  have hordered := sortEdits_ordered edits
  have hperm := sortEdits_perm edits
  have hsortedNoOverlap : NoOverlap (sortEdits edits) :=
    NoOverlap.perm hperm.symm hnooverlap
  have hsortedValid : ∀ edit ∈ sortEdits edits, edit.start ≤ edit.stop := by
    intro edit hmem
    exact hvalid edit (hperm.mem_iff.mp hmem)
  have hchain := chainedFrom_of_sorted_noOverlap 0 (sortEdits edits) hordered
    (fun _ _ => Nat.zero_le _) hsortedNoOverlap hsortedValid
  exact ⟨_, applyEdits_chained_total text (sortEdits edits) hsortedValid hchain⟩

theorem chainedFrom_le_of_mem (cursor : Nat) :
    ∀ edits : List Edit,
      (∀ edit ∈ edits, edit.start ≤ edit.stop) →
        chainedFrom cursor edits = true →
          ∀ edit ∈ edits, cursor ≤ edit.start := by
  intro edits
  induction edits generalizing cursor with
  | nil =>
      intro _ _ edit hmem
      simp at hmem
  | cons head rest ih =>
      intro hvalid h edit hmem
      obtain ⟨hle, hchain⟩ := chainedFrom_cons cursor head rest h
      rcases List.mem_cons.mp hmem with heq | htail
      · subst edit
        exact hle
      · have hvalidHead := hvalid head (by simp)
        have hvalidTail : ∀ other ∈ rest, other.start ≤ other.stop := by
          intro other hother
          exact hvalid other (by simp [hother])
        exact Nat.le_trans (Nat.le_trans hle hvalidHead)
          (ih head.stop hvalidTail hchain edit htail)

theorem noOverlap_of_sorted_chained_from (cursor : Nat) (edits : List Edit)
    (hsorted : edits.Pairwise (fun a b => Edit.leBool a b = true))
    (hvalid : ∀ edit ∈ edits, edit.start ≤ edit.stop)
    (hchain : chainedFrom cursor edits = true) :
    NoOverlap edits := by
  induction edits generalizing cursor with
  | nil => trivial
  | cons head rest ih =>
      obtain ⟨_, hchainRest⟩ := chainedFrom_cons cursor head rest hchain
      have hsortedTail := (List.pairwise_cons.mp hsorted).2
      have hvalidTail : ∀ other ∈ rest, other.start ≤ other.stop := by
        intro other hother
        exact hvalid other (by simp [hother])
      refine ⟨?_, ih head.stop hsortedTail hvalidTail hchainRest⟩
      intro other hother
      exact Or.inl
        (chainedFrom_le_of_mem head.stop rest hvalidTail hchainRest other hother)

theorem noOverlap_of_sorted_chained (edits : List Edit)
    (hsorted : edits.Pairwise (fun a b => Edit.leBool a b = true))
    (hvalid : ∀ edit ∈ edits, edit.start ≤ edit.stop)
    (hchain : chainedFrom 0 edits = true) :
    NoOverlap edits :=
  noOverlap_of_sorted_chained_from 0 edits hsorted hvalid hchain

theorem chainedFrom_false_of_not_noOverlap (edits : List Edit)
    (hsorted : edits.Pairwise (fun a b => Edit.leBool a b = true))
    (hvalid : ∀ edit ∈ edits, edit.start ≤ edit.stop)
    (hno : ¬ NoOverlap edits) :
    chainedFrom 0 edits = false := by
  cases h : chainedFrom 0 edits with
  | false => rfl
  | true => exact absurd (noOverlap_of_sorted_chained edits hsorted hvalid h) hno

theorem applyEditsFrom_none_of_not_chained (text : List Char) (cursor : Nat) :
    ∀ edits : List Edit,
      chainedFrom cursor edits = false → applyEditsFrom text cursor edits = none := by
  intro edits
  induction edits generalizing cursor with
  | nil =>
      intro h
      simp [chainedFrom] at h
  | cons head rest ih =>
      intro h
      by_cases hle : cursor ≤ head.start
      · have hchain : chainedFrom head.stop rest = false := by
          simp [chainedFrom, hle] at h
          exact h
        simp only [applyEditsFrom]
        rw [ite_eq_right (by omega : ¬ head.start < cursor)]
        rw [ih head.stop hchain]
      · have hlt : head.start < cursor := Nat.lt_of_not_ge hle
        simp only [applyEditsFrom]
        rw [ite_eq_left hlt]

theorem applyEdits_sortEdits_none_of_not_noOverlap (text : List Char)
    (edits : List Edit) (hvalid : ∀ edit ∈ edits, edit.start ≤ edit.stop)
    (hno : ¬ NoOverlap edits) :
    applyEdits text (sortEdits edits) = none := by
  have hordered := sortEdits_ordered edits
  have hperm := sortEdits_perm edits
  have hsortedNo : ¬ NoOverlap (sortEdits edits) := by
    intro hs
    exact hno (NoOverlap.perm hperm hs)
  have hsortedValid : ∀ edit ∈ sortEdits edits, edit.start ≤ edit.stop := by
    intro edit hmem
    exact hvalid edit (hperm.mem_iff.mp hmem)
  have hfalse := chainedFrom_false_of_not_noOverlap (sortEdits edits) hordered
    hsortedValid hsortedNo
  simpa [applyEdits] using
    applyEditsFrom_none_of_not_chained text 0 (sortEdits edits) hfalse

theorem applyEdits_sortEdits_accepts_iff (text : List Char) (edits : List Edit)
    (hvalid : ∀ edit ∈ edits, edit.start ≤ edit.stop) :
    (∃ result, applyEdits text (sortEdits edits) = some result) ↔ NoOverlap edits := by
  constructor
  · rintro ⟨result, hresult⟩
    by_cases hno : NoOverlap edits
    · exact hno
    · have hnone := applyEdits_sortEdits_none_of_not_noOverlap text edits hvalid hno
      rw [hnone] at hresult
      simp at hresult
  · intro hno
    exact applyEdits_sortEdits_total text edits hvalid hno

def hasInvalidRange (edits : List Edit) : Bool :=
  edits.any (fun edit => decide (edit.stop < edit.start))

def applyEditsChecked (text : List Char) (edits : List Edit) : Option (List Char) :=
  if hasInvalidRange edits then none else applyEdits text edits

theorem hasInvalidRange_false_of_valid (edits : List Edit)
    (h : ∀ edit ∈ edits, edit.start ≤ edit.stop) :
    hasInvalidRange edits = false := by
  unfold hasInvalidRange
  rw [List.any_eq_false]
  intro edit hmem
  simp [Nat.not_lt.mpr (h edit hmem)]

theorem applyEditsChecked_invalid (text : List Char) (edits : List Edit)
    (h : hasInvalidRange edits = true) :
    applyEditsChecked text edits = none := by
  simp [applyEditsChecked, h]

theorem applyEditsChecked_eq_applyEdits_of_valid (text : List Char) (edits : List Edit)
    (h : hasInvalidRange edits = false) :
    applyEditsChecked text edits = applyEdits text edits := by
  simp [applyEditsChecked, h]

theorem applyEditsChecked_sortEdits_accepts_iff (text : List Char) (edits : List Edit)
    (hvalid : ∀ edit ∈ edits, edit.start ≤ edit.stop) :
    (∃ result, applyEditsChecked text (sortEdits edits) = some result) ↔
      NoOverlap edits := by
  have hperm := sortEdits_perm edits
  have hvalidSorted : ∀ edit ∈ sortEdits edits, edit.start ≤ edit.stop := by
    intro edit hmem
    exact hvalid edit (hperm.mem_iff.mp hmem)
  have hvalidFlag : hasInvalidRange (sortEdits edits) = false :=
    hasInvalidRange_false_of_valid (sortEdits edits) hvalidSorted
  rw [applyEditsChecked_eq_applyEdits_of_valid text (sortEdits edits) hvalidFlag]
  exact applyEdits_sortEdits_accepts_iff text edits hvalid

end OpencodeIpynb
