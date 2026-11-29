package daemon

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"sync"
	"time"

	"github.com/multica-ai/multica/server/internal/daemon/workspacefiles"
	"github.com/multica-ai/multica/server/internal/workspacereviewpeer"
)

var workspaceReviewGitSecret = sync.OnceValue(rand.Text)

type workspaceReviewGitProof struct {
	scope  workspaceReviewPeerScope
	target workspaceReviewPeerTarget
	now    time.Time
}

type workspaceReviewGitSubject [4]string

func gitReviewVersionSubject(id string, grant workspaceReviewGitGrant) workspaceReviewGitSubject {
	if grant.comparison {
		return workspaceReviewGitSubject{"comparison", id, grant.target}
	}
	return workspaceReviewGitSubject{"file", id, grant.target, grant.filePath}
}

func gitReviewIndexSubject(index workspaceReviewIndexAnchor) workspaceReviewGitSubject {
	return workspaceReviewGitSubject{"index", index.indexID, index.head, index.branch}
}

func (p workspaceReviewGitProof) sign(subject workspaceReviewGitSubject) string {
	if subject[1] == "" || !workspacefiles.SupportsHandoff() {
		return ""
	}
	deadline := binary.BigEndian.AppendUint64(nil, uint64(p.now.Add(workspaceReviewPeerLifetime).Unix()))
	return hex.EncodeToString(append(deadline, p.mac(subject, deadline)...))
}

func (p workspaceReviewGitProof) accepts(request workspacereviewpeer.GitReviewRequest) bool {
	if request.Grant == "" || !workspacefiles.SupportsHandoff() {
		return false
	}
	var subject workspaceReviewGitSubject
	switch request.Action {
	case "index":
		subject = gitReviewIndexSubject(workspaceReviewIndexAnchor{request.IndexID, request.Head, request.Branch})
	case "git_manifest", "files":
		subject = gitReviewVersionSubject(request.VersionID, workspaceReviewGitGrant{target: request.Target, comparison: true})
	case "file", "context":
		subject = gitReviewVersionSubject(request.VersionID, workspaceReviewGitGrant{target: request.Target, filePath: request.FilePath})
	default:
		return false
	}
	proof, err := hex.DecodeString(request.Grant)
	if err != nil || len(proof) != 8+sha256.Size {
		return false
	}
	deadline := binary.BigEndian.Uint64(proof[:8])
	return deadline > uint64(p.now.Unix()) && hmac.Equal(proof[8:], p.mac(subject, proof[:8]))
}

func (p workspaceReviewGitProof) mac(subject workspaceReviewGitSubject, deadline []byte) []byte {
	s := p.scope
	// The MAC includes both directory identities to invalidate grants when a
	// checkout or its owning directory is replaced at the same path.
	binding, _ := json.Marshal([]string{s.workspace, s.runtime, s.actor, s.task, s.resource, s.kind,
		p.target.bound, cacheFileIdentity(p.target.boundInfo), p.target.path, cacheFileIdentity(p.target.info),
		subject[0], subject[1], subject[2], subject[3]})
	mac := hmac.New(sha256.New, []byte(workspaceReviewGitSecret()))
	mac.Write(deadline)
	mac.Write(binding)
	return mac.Sum(nil)
}
