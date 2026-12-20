package service

import (
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/multica-ai/multica/server/internal/events"
	"github.com/multica-ai/multica/server/internal/testutil"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func TestGroupChatBudgetNeverRoundsToUnlimited(t *testing.T) {
	policy := ChatAutonomyPolicy{Mode: "autonomous", MaxDurationSeconds: 300, MaxTokenCount: 1001, MaxCostUSDTicks: 23}
	share, ok := groupTaskShare(policy, 4)
	if !ok || share.MaxDurationSeconds != 75 || share.MaxTokenCount != 250 || share.MaxCostUSDTicks != 5 || share.Mode != "autonomous" {
		t.Fatalf("incorrect share: %+v", share)
	}
	if _, ok = groupTaskShare(policy, 24); ok {
		t.Fatal("small budget would become unlimited")
	}
	if !ChatTaskUsesNormalPolicy(db.AgentTaskQueue{Context: []byte(`{"autonomy_policy":{"mode":"normal"}}`)}, db.Agent{RuntimeConfig: []byte(`{"multica_autonomy":{"mode":"autonomous"}}`)}) {
		t.Fatal("explicit normal was lost")
	}
	if ChatTaskUsesNormalPolicy(db.AgentTaskQueue{Context: []byte(`{"autonomy_policy":{"mode":"autonomous"}}`)}, db.Agent{}) || ChatTaskUsesNormalPolicy(db.AgentTaskQueue{}, db.Agent{RuntimeConfig: []byte(`{"multica_autonomy":{"mode":"autonomous"}}`)}) {
		t.Fatal("an autonomous run accepted a standard supplement")
	}
}

func TestGroupChatDispatchGuardsAndSynthesis(t *testing.T) {
	pool := sharedTestPool(t)
	q := db.New(pool)
	svc := NewTaskService(q, pool, nil, events.New())
	fx := testutil.New(pool, "", "")
	suffix := fmt.Sprint(time.Now().UnixNano())
	owner := fx.User(t, "Owner", "planning-"+suffix+"@example.test")
	ws := fx.Workspace(t, "Group coordination", "group-coordination-"+suffix, testutil.Cols{"issue_prefix": "PLAN"})
	fx.WorkspaceID, fx.UserID = ws, owner
	fx.Member(t, ws, owner, "owner")
	runtime := fx.Runtime(t, "Runtime")
	lead := fx.Agent(t, "Lead", runtime)
	worker := fx.Agent(t, "Worker", runtime)
	stranger := fx.Agent(t, "Later", runtime)
	agent, err := q.GetAgent(t.Context(), util.MustParseUUID(lead))
	if err != nil {
		t.Fatal(err)
	}
	fx.Exec(t, `INSERT INTO workspace_jev_config(workspace_id,config,revision) VALUES($1,'{"source":"agent_context","timeout_seconds":45}',1)`, ws)
	fx.Cleanup(t, "DELETE FROM workspace_jev_config WHERE workspace_id=$1", ws)

	for _, tc := range []string{"cancelled", "failed", "archived", "scope changed", "membership changed", "no outcome", "empty plan", "no response", "success", "completed specialist"} {
		t.Run(tc, func(t *testing.T) {
			ctx := t.Context()
			id := fx.ChatSession(t, lead, testutil.Cols{"kind": "group", "runtime_id": runtime, "explicitly_created_at": testutil.Raw("now()")})
			fx.Exec(t, `INSERT INTO chat_participant(chat_session_id,member_type,member_id) VALUES ($1,'agent',$2)`, id, worker)
			fx.Cleanup(t, `DELETE FROM chat_participant WHERE chat_session_id=$1`, id)
			fx.Cleanup(t, `DELETE FROM agent_task_queue WHERE chat_session_id=$1`, id)
			fx.Cleanup(t, `DELETE FROM chat_message WHERE chat_session_id=$1`, id)
			session, err := q.GetChatSession(ctx, util.MustParseUUID(id))
			if err != nil {
				t.Fatal(err)
			}
			fx.Exec(t, "UPDATE workspace_jev_config SET revision=1 WHERE workspace_id=$1", ws)
			send, err := svc.SendDirectChatMessage(WithChatAutonomyPolicy(ctx, &ChatAutonomyPolicy{Mode: "autonomous", MaxDurationSeconds: 300, MaxTokenCount: 3000}), session, agent, session.CreatorID, "Plan work", nil, "member", session.CreatorID, nil)
			if err != nil {
				t.Fatal(err)
			}
			origin := send.Task
			if !origin.ID.Valid || origin.ChatInputTaskID != origin.ID {
				t.Fatalf("missing input owner")
			}
			fx.Exec(t, "UPDATE workspace_jev_config SET revision=2 WHERE workspace_id=$1", ws)
			status := "completed"
			switch tc {
			case "cancelled", "failed":
				status = tc
			case "archived":
				fx.Exec(t, "UPDATE chat_session SET status='archived' WHERE id=$1", id)
			case "scope changed":
				fx.Exec(t, "UPDATE chat_session SET project_id=$2 WHERE id=$1", id, fx.Project(t, "Another project"))
			case "membership changed":
				fx.Exec(t, "DELETE FROM chat_participant WHERE chat_session_id=$1", id)
			}
			fx.Exec(t, `INSERT INTO chat_participant(chat_session_id,member_type,member_id) VALUES ($1,'agent',$2)`, id, stranger)
			fx.Exec(t, "UPDATE agent_task_queue SET status=$2 WHERE id=$1", origin.ID, status)
			if tc != "no outcome" {
				body, kind := "Inspect the workspace.", "message"
				if tc == "empty plan" {
					body = "  "
				} else if tc == "no response" {
					body, kind = chatNoResponseFallback, "no_response"
				}
				fx.Exec(t, `INSERT INTO chat_message(chat_session_id, task_id, role, content, message_kind) VALUES ($1,$2,'assistant',$3,$4)`, id, origin.ID, body, kind)
			}
			origin.Status = status
			// Replay both the genuine terminal event and a stale completion.
			svc.maybeAdvanceGroupCollaboration(ctx, origin)
			origin.Status = "completed"
			var replay sync.WaitGroup
			for range 2 {
				replay.Add(1)
				go func() { defer replay.Done(); svc.maybeAdvanceGroupCollaboration(ctx, origin) }()
			}
			replay.Wait()
			counts := func(specialists, synthesis int32) {
				t.Helper()
				c, err := q.GetGroupCollaborationTaskCounts(ctx, db.GetGroupCollaborationTaskCountsParams{ChatSessionID: session.ID, ChatInputTaskID: origin.ID})
				if err != nil || c.SpecialistTotal != specialists || c.SynthesisTotal != synthesis {
					t.Fatalf("counts=%+v err=%v", c, err)
				}
			}
			check := func(phase, agentID string) db.AgentTaskQueue {
				t.Helper()
				var taskID string
				err := pool.QueryRow(ctx, `SELECT id::text FROM agent_task_queue WHERE chat_input_task_id=$1 AND context->'group_collaboration'->>'phase'=$2 AND agent_id=$3`, origin.ID, phase, agentID).Scan(&taskID)
				if err != nil {
					t.Fatal(err)
				}
				task, err := q.GetAgentTask(ctx, util.MustParseUUID(taskID))
				var fields struct {
					Policy ChatAutonomyPolicy `json:"autonomy_policy"`
					Jev    struct {
						Revision int `json:"revision"`
					} `json:"workspace_jev"`
				}
				if err != nil || json.Unmarshal(task.Context, &fields) != nil || fields.Policy.Mode != "autonomous" || fields.Policy.MaxDurationSeconds != 100 || fields.Policy.MaxTokenCount != 1000 || fields.Jev.Revision != 1 {
					t.Fatalf("phase %s lost the original policy or Jev snapshot: %+v %v", phase, fields, err)
				}
				return task
			}
			check("lead_plan", lead)
			switch tc {
			case "success", "completed specialist":
				counts(1, 0)
				specialist := check("specialist", worker)
				specialist.Status = "failed"
				body := "worker failed to connect"
				if tc == "completed specialist" {
					specialist.Status = "completed"
					body = "verified report"
				}
				fx.Exec(t, "UPDATE agent_task_queue SET status=$2 WHERE id=$1", specialist.ID, specialist.Status)
				fx.Exec(t, `INSERT INTO chat_message(chat_session_id, task_id, role, content) VALUES ($1,$2,'assistant',$3)`, id, specialist.ID, body)
				svc.maybeAdvanceGroupCollaboration(ctx, specialist)
				svc.maybeAdvanceGroupCollaboration(ctx, specialist)
				counts(1, 1)
				summary := string(check("synthesis", lead).Context)
				if strings.Contains(summary, "worker failed to connect") ||
					strings.Contains(summary, "verified report") != (specialist.Status == "completed") ||
					strings.Contains(summary, "did not return a report") != (specialist.Status == "failed") {
					t.Fatalf("incorrect specialist evidence in %s", summary)
				}
			case "membership changed":
				counts(0, 1)
				check("synthesis", lead)
			default:
				counts(0, 0)
			}
		})
	}
}

func TestGroupReportAvailability(t *testing.T) {
	if unavailable := groupReports(nil, 2, true); !strings.Contains(unavailable, "No invited specialist was available") {
		t.Fatalf("missing invitation status: %q", unavailable)
	}
	if empty := groupReports(nil, 2, false); !strings.Contains(empty, "no reports were received") {
		t.Fatalf("missing empty-batch status: %q", empty)
	}
	one := []db.ChatMessage{{Content: "Verified"}}
	if partial := groupReports(one, 2, false); !strings.Contains(partial, "Some specialists") || !strings.Contains(partial, "Verified") {
		t.Fatalf("missing partial report: %q", partial)
	}
	if complete := groupReports(one, 1, false); complete != "Specialist report:\nVerified" {
		t.Fatalf("complete report was marked missing: %q", complete)
	}
}

func TestGroupPlanAndReportLimits(t *testing.T) {
	const limit = maxGroupCollaborationTextBytes
	for _, prefix := range []string{"", "x", "xy", "😀"} {
		input := prefix + strings.Repeat("组", limit)
		got := truncateGroupCollaborationText(input)
		kept, truncated := strings.CutSuffix(got, groupTruncated)
		if !truncated || !utf8.ValidString(kept) || !strings.HasPrefix(input, kept) || len(kept) > limit || len(kept) < limit-2 {
			t.Fatalf("prefix=%q kept %d bytes", prefix, len(kept))
		}
	}
	body := strings.Repeat("a", 32<<10)
	if n := testing.AllocsPerRun(10, func() { _ = truncateGroupCollaborationText(body) }); n > 2 {
		t.Fatalf("truncating one plan took %v allocations", n)
	}
	reports := make([]db.ChatMessage, 20)
	for i := range reports {
		reports[i].Content = strings.Repeat("验收", limit)
	}
	bundle := groupReports(reports, 21, false)
	if len(bundle) > maxGroupReportsBytes || !utf8.ValidString(bundle) ||
		strings.Count(bundle, "Specialist report:") != len(reports) || !strings.Contains(bundle, "did not return") {
		t.Fatalf("incomplete or oversized summary, %d bytes", len(bundle))
	}
}

func TestGroupRetryDoesNotResetLimit(t *testing.T) {
	start := time.Now()
	task := db.AgentTaskQueue{
		StartedAt:   pgtype.Timestamptz{Time: start, Valid: true},
		CompletedAt: pgtype.Timestamptz{Time: start.Add(1250 * time.Millisecond), Valid: true},
	}
	p := ChatAutonomyPolicy{Mode: "autonomous", MaxDurationSeconds: 3, MaxTokenCount: 15, MaxCostUSDTicks: 25}
	usage := []db.TaskUsage{{InputTokens: 4, OutputTokens: 3, CacheReadTokens: 1, CacheWriteTokens: 2, CostUsdTicks: pgtype.Int8{Int64: 5, Valid: true}}}
	left, ok := remainingGroupBudget(task, p, usage)
	if !ok || left.MaxDurationSeconds != 1 || left.MaxTokenCount != 5 || left.MaxCostUSDTicks != 20 {
		t.Fatalf("remaining=%+v allowed=%v", left, ok)
	}
	for _, more := range []db.TaskUsage{
		{InputTokens: 5, CostUsdTicks: pgtype.Int8{Valid: true}},
		{CostUsdTicks: pgtype.Int8{Int64: 20, Valid: true}},
		{InputTokens: 1},
	} {
		if _, ok := remainingGroupBudget(task, p, append(usage, more)); ok {
			t.Fatal("exhausted or unknown budget became unlimited")
		}
	}
	if _, ok := remainingGroupBudget(task, left, nil); ok {
		t.Fatal("exhausted time limit")
	}
}

func TestGroupTerminalRecoveryAndRetry(t *testing.T) {
	pool := sharedTestPool(t)
	q := db.New(pool)
	svc := NewTaskService(q, pool, nil, events.New())
	fx := testutil.New(pool, "", "")
	s := fmt.Sprint(time.Now().UnixNano())
	owner := fx.User(t, "Owner", "user"+s+"@example.test")
	ws := fx.Workspace(t, "Chat", "group-retry-"+s, testutil.Cols{"issue_prefix": "ROOM"})
	fx.WorkspaceID, fx.UserID = ws, owner
	fx.Member(t, ws, owner, "owner")
	runtime := fx.Runtime(t, "Runtime")
	lead := fx.Agent(t, "Lead", runtime)
	a := fx.Agent(t, "Research", runtime)
	b := fx.Agent(t, "Testing", runtime)
	agent, err := q.GetAgent(t.Context(), util.MustParseUUID(lead))
	if err != nil {
		t.Fatal(err)
	}

	for _, phase := range []string{"lead_plan", "specialist", "synthesis", "archived", "recover", "revoked retry", "missing member", "deferred stop", "synthesis stop"} {
		t.Run(phase, func(t *testing.T) {
			ctx := t.Context()
			id := fx.ChatSession(t, lead, testutil.Cols{"kind": "group", "runtime_id": runtime, "explicitly_created_at": testutil.Raw("now()")})
			for _, member := range []string{lead, a, b} {
				fx.Exec(t, `INSERT INTO chat_participant(chat_session_id,member_type,member_id) VALUES ($1,'agent',$2)`, id, member)
			}
			fx.Cleanup(t, `DELETE FROM chat_participant WHERE chat_session_id=$1`, id)
			fx.Cleanup(t, `DELETE FROM agent_task_queue WHERE chat_session_id=$1`, id)
			fx.Cleanup(t, `DELETE FROM chat_message WHERE chat_session_id=$1`, id)
			session, err := q.GetChatSession(ctx, util.MustParseUUID(id))
			if err != nil {
				t.Fatal(err)
			}
			m, err := svc.SendDirectChatMessage(WithChatAutonomyPolicy(ctx, &ChatAutonomyPolicy{Mode: "autonomous", MaxTokenCount: 400, MaxDurationSeconds: 120}), session, agent, session.CreatorID, "Original instruction", nil, "member", session.CreatorID, nil)
			if err != nil {
				t.Fatal(err)
			}
			task := m.Task
			complete := func(row db.AgentTaskQueue) {
				fx.Exec(t, `UPDATE agent_task_queue SET status='completed' WHERE id=$1`, row.ID)
				fx.Exec(t, `INSERT INTO chat_message(chat_session_id,task_id,role,content) VALUES ($1,$2,'assistant','Task report')`, session.ID, row.ID)
				row.Status = "completed"
				svc.maybeAdvanceGroupCollaboration(ctx, row)
			}
			children := func(count int) []db.AgentTaskQueue {
				pending, err := q.ListPendingChatTasksForSession(ctx, session.ID)
				if err != nil || len(pending) != count {
					t.Fatalf("pending=%d want=%d err=%v", len(pending), count, err)
				}
				out := []db.AgentTaskQueue{}
				for _, p := range pending {
					v, err := q.GetAgentTask(ctx, p.ID)
					if err != nil {
						t.Fatal(err)
					}
					out = append(out, v)
				}
				return out
			}

			fx.Cleanup(t, `DELETE FROM group_chat_transition WHERE task_id IN (SELECT id FROM agent_task_queue WHERE chat_session_id=$1)`, id)
			fx.Cleanup(t, `DELETE FROM task_usage WHERE task_id IN (SELECT id FROM agent_task_queue WHERE chat_session_id=$1)`, id)
			if phase == "missing member" {
				fx.Exec(t, `DELETE FROM chat_participant WHERE chat_session_id=$1 AND member_id=$2`, id, a)
				complete(task)
				complete(children(1)[0])
				final := children(1)[0]
				if groupTaskPhase(final) != "synthesis" || !strings.Contains(string(final.Context), "did not return") {
					t.Fatal("synthesis omitted an unavailable invitation")
				}
				return
			}
			if phase != "lead_plan" {
				complete(task)
				rows := children(2)
				task = rows[0]
				if phase == "archived" {
					if _, err := svc.CancelTasksForAgent(ctx, rows[0].AgentID); err != nil {
						t.Fatal(err)
					}
					if _, err := svc.CancelTasksForArchivedAgent(ctx, rows[1].AgentID); err != nil {
						t.Fatal(err)
					}
					if got := children(1)[0]; groupTaskPhase(got) != "synthesis" || !strings.Contains(string(got.Context), "did not return") {
						t.Fatalf("missing partial synthesis %s", got.Context)
					}
					return
				}
				complete(rows[1])
				if phase == "synthesis" || phase == "synthesis stop" {
					complete(task)
					task = children(1)[0]
				}
			}
			if phase == "deferred stop" || phase == "synthesis stop" {
				if phase == "deferred stop" {
					fx.Exec(t, `UPDATE agent_task_queue SET status='cancelled', chat_finalize_deferred_at=now() WHERE id=$1`, task.ID)
					if !svc.FinalizeDeferredCancelledChat(ctx, task.ID) {
						t.Fatal("did not settle a pending stop")
					}
				} else if result, err := svc.CancelTaskWithResult(ctx, task.ID, CancelTaskOptions{ClientSupportsDraftRestore: true}); err != nil || result.CancelledChatMessage != nil {
					t.Fatalf("stop returned a draft or error: %+v %v", result, err)
				}
				var users, drafts int
				err = pool.QueryRow(ctx, `SELECT (SELECT count(*) FROM chat_message WHERE task_id=$1 AND role='user'),(SELECT count(*) FROM chat_draft_restore WHERE task_id=$2)`, m.Task.ID, task.ID).Scan(&users, &drafts)
				if err != nil || users != 1 || drafts != 0 {
					t.Fatalf("users=%d drafts=%d err=%v", users, drafts, err)
				}
				return
			}
			fx.Exec(t, `UPDATE agent_task_queue SET status='failed',max_attempts=3,failure_reason='runtime_offline',completed_at=now() WHERE id=$1`, task.ID)
			task, err = q.GetAgentTask(ctx, task.ID)
			if err != nil {
				t.Fatal(err)
			}
			fx.Exec(t, `INSERT INTO task_usage(task_id,provider,model,input_tokens,output_tokens) VALUES ($1,'test','example',3,4)`, task.ID)
			if err := SettleTerminalTaskState(ctx, q, task); err != nil {
				t.Fatal(err)
			}
			if phase == "revoked retry" {
				fx.Exec(t, `DELETE FROM chat_participant WHERE chat_session_id=$1 AND member_id=$2`, id, task.AgentID)
				if svc.HandleFailedTasks(ctx, []db.AgentTaskQueue{task}) != 0 {
					t.Fatal("a revoked member was retried")
				}
				if final := children(1)[0]; groupTaskPhase(final) != "synthesis" {
					t.Fatal("revoked member blocked synthesis")
				}
				return
			}
			if phase == "recover" {
				// A notification racing the sweeper must not synthesize early.
				svc.maybeAdvanceGroupCollaboration(ctx, task)
				children(0)
				fx.Exec(t, `UPDATE group_chat_transition SET next_attempt_at=now()-interval '1 minute' WHERE task_id=$1`, task.ID)
				if err := NewTaskService(q, pool, nil, events.New()).RecoverGroupChatTransitions(ctx, 100); err != nil {
					t.Fatal(err)
				}
			} else {
				if got := svc.HandleFailedTasks(ctx, []db.AgentTaskQueue{task}); got != 1 {
					t.Fatalf("retries=%d", got)
				}
			}
			if got := svc.HandleFailedTasks(ctx, []db.AgentTaskQueue{task}); got != 0 {
				t.Fatal("duplicate retry on replay")
			}
			retry := children(1)[0]
			if retry.InitiatorUserID != session.CreatorID || retry.ChatInputTaskID != m.Task.ID || retry.RetryOfTaskID != task.ID ||
				!strings.Contains(string(retry.Context), `"max_token_count": 93`) {
				t.Fatalf("bad retry %s", retry.Context)
			}
			if err := checkChatTaskStartScope(ctx, q, retry); err != nil {
				t.Fatal(err)
			}
			if phase == "specialist" {
				fx.Exec(t, `DELETE FROM chat_participant WHERE chat_session_id=$1 AND member_id=$2`, id, retry.AgentID)
				if err := checkChatTaskStartScope(ctx, q, retry); err == nil {
					t.Fatal("removed member could still start retry")
				}
				return
			}
			if phase == "recover" {
				complete(retry)
				svc.maybeAdvanceGroupCollaboration(ctx, task)
				final := children(1)[0]
				if groupTaskPhase(final) != "synthesis" || strings.Contains(string(final.Context), "did not return") || !strings.Contains(string(final.Context), `"max_token_count": 100`) {
					t.Fatalf("unexpected synthesis %s", final.Context)
				}
			}
		})
	}
}
