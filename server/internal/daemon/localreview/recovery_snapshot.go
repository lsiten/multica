package localreview

// RecoverySnapshot carries only Git transaction metadata. It is not a UI diff.
func (v ReviewVersion) RecoverySnapshot(id string) Snapshot {
	h := v.Header
	return Snapshot{ID: id, Path: h.Repository, Branch: h.Branch, Target: h.Target, Head: h.Head, TargetHead: h.TargetHead, Base: h.Base, Dirty: h.Dirty, Committed: h.Committed}
}
