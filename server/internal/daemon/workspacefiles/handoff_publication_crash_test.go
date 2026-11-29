//go:build linux || darwin

package workspacefiles

import (
	"crypto/sha256"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

func TestHandoffPublicationAfterProcessExit(t *testing.T) {
	if dir := os.Getenv("MULTICA_TEST_HANDOFF_PUBLICATION_DIR"); dir != "" {
		waitAtHandoffPublication(t, dir, os.Getenv("MULTICA_TEST_HANDOFF_PUBLICATION_PHASE"))
		return
	}
	for _, phase := range []string{"before rename", "after rename"} {
		t.Run(phase, func(t *testing.T) {
			dir := t.TempDir()
			child := exec.CommandContext(t.Context(), os.Args[0], "-test.run=^TestHandoffPublicationAfterProcessExit$")
			child.Env = append(os.Environ(), "MULTICA_TEST_HANDOFF_PUBLICATION_DIR="+dir, "MULTICA_TEST_HANDOFF_PUBLICATION_PHASE="+phase)
			child.Stderr = os.Stderr
			child.Stdout = os.Stdout
			require.NoError(t, child.Start())
			defer child.Wait()
			defer child.Process.Kill()
			var proof HandoffPublicationProof
			require.Eventually(t, func() bool {
				body, err := os.ReadFile(filepath.Join(dir, "proof.json"))
				return err == nil && json.Unmarshal(body, &proof) == nil
			}, 5*time.Second, 10*time.Millisecond)
			require.NoError(t, child.Process.Kill())
			require.Error(t, child.Wait())

			root, err := os.OpenRoot(dir)
			require.NoError(t, err)
			defer root.Close()
			target := HandoffPath{Root: root, Path: "arrived"}
			if phase == "before rename" {
				assertHandoffAbsent(t, target)
				require.False(t, ConfirmHandoffPublication(target, proof))
				require.NoError(t, root.WriteFile(target.Path, []byte("an unrelated entry"), 0o600))
				require.True(t, DiscardInterruptedHandoff(target, proof))
				assertHandoffStagesClean(t, root, ".")
				assertHandoffContent(t, target, "an unrelated entry")
			} else {
				require.False(t, DiscardInterruptedHandoff(target, proof))
				require.True(t, ConfirmHandoffPublication(target, proof))
				assertHandoffContent(t, target, "payload")
			}
		})
	}
}

func waitAtHandoffPublication(t *testing.T, dir, phase string) {
	root, err := os.OpenRoot(dir)
	require.NoError(t, err)
	defer root.Close()
	content := []byte("payload")
	target := HandoffPath{Root: root, Path: "arrived"}
	stage, err := OpenHandoffFile(t.Context(), target, HandoffFileManifest{Bytes: int64(len(content)), SHA256: sha256.Sum256(content)})
	require.NoError(t, err)
	_, err = stage.Write(content)
	require.NoError(t, err)
	var proof HandoffPublicationProof
	wait := func() {
		body, err := json.Marshal(proof)
		require.NoError(t, err)
		require.NoError(t, root.WriteFile("proof.json", body, 0o600))
		<-time.After(30 * time.Second)
	}
	_, err = stage.PublishWithProof(t.Context(), func(value HandoffPublicationProof) error {
		proof = value
		if phase == "before rename" {
			wait()
		}
		return nil
	})
	require.NoError(t, err)
	require.NotEmpty(t, proof.Stage)
	wait()
}
