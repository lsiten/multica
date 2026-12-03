package daemon

import "github.com/multica-ai/multica/server/pkg/agent"

// Native skill invocation rebuilds the prompt, so it needs the private brief too.
func prependRuntimeBrief(prompt string, invocation *agent.SkillInvocation, brief string) string {
	if brief == "" {
		return prompt
	}
	prefix := runtimeBriefPrefix(brief)
	if invocation != nil {
		invocation.Prompt = prefix + invocation.Prompt
		invocation.PlatformPrompt = prefix + invocation.PlatformPrompt
	}
	return prefix + prompt
}

func runtimeBriefPrefix(brief string) string {
	return brief + "\n\n"
}
