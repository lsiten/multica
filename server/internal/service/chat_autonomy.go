package service

import (
	"context"
	"encoding/json"

	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// ChatAutonomyPolicy is a per-message execution override. It is carried in the
// task context and never mutates the Agent's saved runtime configuration.
type ChatAutonomyPolicy struct {
	Mode               string `json:"mode"`
	MaxDurationSeconds int    `json:"max_duration_seconds"`
	MaxTokenCount      int64  `json:"max_token_count"`
	MaxCostUSDTicks    int64  `json:"max_cost_usd_ticks"`
}

type chatAutonomyPolicyContextKey struct{}

func WithChatAutonomyPolicy(ctx context.Context, policy *ChatAutonomyPolicy) context.Context {
	if policy == nil {
		return ctx
	}
	return context.WithValue(ctx, chatAutonomyPolicyContextKey{}, policy)
}

func chatAutonomyPolicyFromContext(ctx context.Context) *ChatAutonomyPolicy {
	policy, _ := ctx.Value(chatAutonomyPolicyContextKey{}).(*ChatAutonomyPolicy)
	return policy
}

// A supplement cannot change the running turn's policy. A standard-mode
// message must not silently join an autonomous run.
func ChatTaskUsesNormalPolicy(task db.AgentTaskQueue, agent db.Agent) bool {
	var envelope struct {
		Policy *ChatAutonomyPolicy `json:"autonomy_policy"`
	}
	if len(task.Context) > 0 && json.Unmarshal(task.Context, &envelope) != nil {
		return false
	}
	if envelope.Policy != nil {
		return envelope.Policy.Mode == "normal"
	}
	var config struct {
		Policy *ChatAutonomyPolicy `json:"multica_autonomy"`
	}
	if len(agent.RuntimeConfig) > 0 && json.Unmarshal(agent.RuntimeConfig, &config) != nil {
		return false
	}
	return config.Policy == nil || config.Policy.Mode == "normal"
}
