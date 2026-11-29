package localreview

import (
	"context"

	"github.com/multica-ai/multica/server/pkg/protocol"
)

// Exclude live receive/copy stages before Git enumerates files or produces a
// diff. The namespace may be at the repository root or under any directory.
const workspaceHandoffExclude = ":(top,icase,glob,exclude)**/" + protocol.WorkspaceHandoffStagingNamespace + "/**"

func gitWithHandoffExcluded(ctx context.Context, path string, args ...string) (string, error) {
	return gitWithHandoffPathspec(ctx, path, "", args...)
}

func gitWithHandoffPathspec(ctx context.Context, path, file string, args ...string) (string, error) {
	args = append(args, "--", workspaceHandoffExclude)
	if file != "" {
		args = append(args, ":(top,literal)"+file)
	}
	return runGit(ctx, gitCommand{path: path, args: args, literalPaths: "0"})
}
