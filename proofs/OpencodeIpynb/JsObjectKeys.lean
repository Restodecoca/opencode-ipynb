import OpencodeIpynb.InsertSorted

namespace OpencodeIpynb

abbrev JsKey := List Nat

def indexLe (indexValue : JsKey → Nat) (a b : JsKey) : Bool :=
  decide (indexValue a ≤ indexValue b)

def objectKeys (isIndex : JsKey → Bool) (indexValue : JsKey → Nat)
    (creationOrder : List JsKey) : List JsKey :=
  (creationOrder.filter isIndex).mergeSort (indexLe indexValue) ++
    creationOrder.filter (fun key => !isIndex key)

theorem indexLe_trans (indexValue : JsKey → Nat) (a b c : JsKey)
    (hab : indexLe indexValue a b = true)
    (hbc : indexLe indexValue b c = true) :
    indexLe indexValue a c = true := by
  simp only [indexLe, decide_eq_true_eq] at hab hbc ⊢
  omega

theorem indexLe_total (indexValue : JsKey → Nat) (a b : JsKey) :
    indexLe indexValue a b || indexLe indexValue b a = true := by
  simp only [indexLe, Bool.or_eq_true, decide_eq_true_eq]
  omega

theorem objectKeys_spec (isIndex : JsKey → Bool) (indexValue : JsKey → Nat)
    (keys : List JsKey) :
    objectKeys isIndex indexValue keys =
      (keys.filter isIndex).mergeSort (indexLe indexValue) ++
        keys.filter (fun key => !isIndex key) := rfl

theorem objectKeys_indices_sorted (isIndex : JsKey → Bool)
    (indexValue : JsKey → Nat) (keys : List JsKey) :
    List.Pairwise (fun a b => indexLe indexValue a b = true)
      ((keys.filter isIndex).mergeSort (indexLe indexValue)) :=
  List.pairwise_mergeSort (indexLe_trans indexValue) (indexLe_total indexValue)
    (keys.filter isIndex)

theorem filter_eq_nil_of_all_false (predicate : JsKey → Bool) :
    ∀ keys : List JsKey,
      (∀ key ∈ keys, predicate key = false) → keys.filter predicate = [] := by
  intro keys
  induction keys with
  | nil => intro _; rfl
  | cons head rest ih =>
      intro h
      have hhead : predicate head = false := h head (by simp)
      have hrest : ∀ key ∈ rest, predicate key = false := by
        intro key hmem
        exact h key (by simp [hmem])
      simp [List.filter, hhead, ih hrest]

theorem filter_not_eq_self_of_all_false (predicate : JsKey → Bool) :
    ∀ keys : List JsKey,
      (∀ key ∈ keys, predicate key = false) →
        keys.filter (fun key => !predicate key) = keys := by
  intro keys
  induction keys with
  | nil => intro _; rfl
  | cons head rest ih =>
      intro h
      have hhead : predicate head = false := h head (by simp)
      have hrest : ∀ key ∈ rest, predicate key = false := by
        intro key hmem
        exact h key (by simp [hmem])
      simp [List.filter, hhead, ih hrest]

theorem objectKeys_eq_creationOrder_of_no_index (isIndex : JsKey → Bool)
    (indexValue : JsKey → Nat) (keys : List JsKey)
    (h : ∀ key ∈ keys, isIndex key = false) :
    objectKeys isIndex indexValue keys = keys := by
  have hnone : keys.filter isIndex = [] := filter_eq_nil_of_all_false isIndex keys h
  have hself : keys.filter (fun key => !isIndex key) = keys :=
    filter_not_eq_self_of_all_false isIndex keys h
  simp [objectKeys, hnone, hself]

theorem mem_insertSortedBy_units (keys : List JsKey) (key : JsKey)
    (hnew : ¬ hasKey keys key = true) :
    ∀ item : JsKey,
      item ∈ insertSortedBy unitLtFrom hasKey keys key →
        item = key ∨ item ∈ keys := by
  intro item hmem
  obtain ⟨pre, post, hres, horig⟩ :=
    insertSortedBy_positions unitLtFrom hasKey keys key hnew
  rw [hres] at hmem
  simp only [List.mem_append, List.mem_singleton] at hmem
  rcases hmem with hleft | hpost
  · rcases hleft with hpre | hmid
    · exact Or.inr (by rw [horig]; exact List.mem_append.mpr (Or.inl hpre))
    · exact Or.inl hmid
  · exact Or.inr (by rw [horig]; exact List.mem_append.mpr (Or.inr hpost))

theorem objectKeys_insertSorted_sorted (isIndex : JsKey → Bool)
    (indexValue : JsKey → Nat)
    (keys : List JsKey) (key : JsKey)
    (hkeys : ∀ item ∈ keys, isIndex item = false)
    (hkey : isIndex key = false)
    (hnew : ¬ hasKey keys key = true)
    (hsorted : isSortedBy unitLtFrom keys = true) :
    isSortedBy unitLtFrom
      (objectKeys isIndex indexValue
        (insertSortedBy unitLtFrom hasKey keys key)) = true := by
  have hno : ∀ item ∈ insertSortedBy unitLtFrom hasKey keys key,
      isIndex item = false := by
    intro item hmem
    rcases mem_insertSortedBy_units keys key hnew item hmem with heq | hmem'
    · subst item
      exact hkey
    · exact hkeys item hmem'
  rw [objectKeys_eq_creationOrder_of_no_index isIndex indexValue _ hno]
  exact insertSortedBy_units_sorted keys key hnew hsorted

end OpencodeIpynb
