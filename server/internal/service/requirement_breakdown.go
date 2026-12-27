package service

import (
	"context"
	"encoding/json"
	"errors"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/issueguard"
	"github.com/multica-ai/multica/server/internal/issuestatus"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

const RequirementBreakdownKey = "requirement-breakdown"

type RequirementPlanItem struct {
	Key             string   `json:"key"`
	Title           string   `json:"title"`
	Deliverable     string   `json:"deliverable"`
	Acceptance      string   `json:"acceptance"`
	Owner           string   `json:"owner"`
	DependsOn       []string `json:"depends_on,omitempty"`
	ExistingIssueID string   `json:"existing_issue_id,omitempty"`
}

type requirementPlanSelection struct {
	Key         string  `json:"key"`
	Title       string  `json:"title,omitempty"`
	Start       bool    `json:"start,omitempty"`
	Deliverable *string `json:"deliverable,omitempty"`
	Acceptance  *string `json:"acceptance,omitempty"`
}

type requirementCreatedIssue struct {
	result  IssueCreateResult
	params  IssueCreateParams
	options IssueCreateOpts
}

type requirementPlanResult struct {
	created []requirementCreatedIssue
	IDs     []string
}

func prepareRequirementPlan(ctx context.Context, q *db.Queries, issue db.Issue, input *HumanRequestInput) error {
	if input.Kind != "input" || len(input.RequirementPlan) == 0 || len(input.RequirementPlan) > 12 {
		return ErrHumanRequestInput
	}
	children, err := q.ListRequirementSubIssues(ctx, db.ListRequirementSubIssuesParams{WorkspaceID: issue.WorkspaceID, RequirementIssueID: issue.ID})
	if err != nil {
		return err
	}
	seen := map[string]bool{}
	titles := map[string]bool{}
	for i := range input.RequirementPlan {
		item := &input.RequirementPlan[i]
		item.Key = strings.TrimSpace(item.Key)
		item.Title = strings.TrimSpace(item.Title)
		titleKey := issueguard.NormalizeTitle(item.Title)
		if !shortText(item.Key, 40) || !shortText(item.Title, 180) || !shortText(item.Deliverable, 800) ||
			!shortText(item.Acceptance, 800) || seen[item.Key] || titles[titleKey] {
			return ErrHumanRequestInput
		}
		switch item.Owner {
		case "agent", "member", "unassigned":
		default:
			return ErrHumanRequestInput
		}
		deps := map[string]bool{}
		for _, prerequisite := range item.DependsOn {
			if !seen[prerequisite] || deps[prerequisite] {
				return ErrHumanRequestInput
			}
			deps[prerequisite] = true
		}

		item.ExistingIssueID = ""
		for _, child := range children {
			if child.ProjectID == issue.ProjectID && issueguard.NormalizeTitle(child.Title) == titleKey {
				item.ExistingIssueID = util.UUIDToString(child.ID)
				break
			}
		}
		seen[item.Key] = true
		titles[titleKey] = true
	}
	return nil
}

func (s *TaskService) createRequirementPlan(ctx context.Context, tx pgx.Tx, q *db.Queries, row db.HumanRequest, input HumanRequestInput, answer HumanRequestAnswer) (requirementPlanResult, error) {
	var result requirementPlanResult
	var selection []requirementPlanSelection
	if tx == nil || json.Unmarshal([]byte(answer.Answer), &selection) != nil || len(selection) == 0 || len(selection) > len(input.RequirementPlan) {
		return result, ErrHumanRequestInput
	}
	selected := make(map[string]requirementPlanSelection, len(selection))
	for _, item := range selection {
		if _, exists := selected[item.Key]; exists {
			return result, ErrHumanRequestInput
		}
		selected[item.Key] = item
	}
	root, err := q.GetIssueInWorkspace(ctx, db.GetIssueInWorkspaceParams{WorkspaceID: row.WorkspaceID, ID: row.IssueID})
	if err != nil {
		return result, err
	}
	issueService := NewIssueService(s.Queries, s.TxStarter, s.Bus, s.Analytics, s)
	createdByKey := make(map[string]pgtype.UUID, len(selection))
	titles := make(map[string]bool, len(selection))
	children, err := q.ListRequirementSubIssues(ctx, db.ListRequirementSubIssuesParams{WorkspaceID: root.WorkspaceID, RequirementIssueID: root.ID})
	if err != nil {
		return result, err
	}
	existing := make(map[string]bool, len(children))
	for _, child := range children {
		if child.ProjectID == root.ProjectID {
			existing[issueguard.NormalizeTitle(child.Title)] = true
		}
	}
	for _, item := range input.RequirementPlan {
		if item.ExistingIssueID != "" {
			id, err := util.ParseUUID(item.ExistingIssueID)
			if err != nil {
				return result, ErrHumanRequestConflict
			}
			current, err := q.LockIssueForDescriptionUpdate(ctx, db.LockIssueForDescriptionUpdateParams{WorkspaceID: root.WorkspaceID, ID: id})
			if errors.Is(err, pgx.ErrNoRows) {
				return result, ErrHumanRequestConflict
			}
			if err != nil {
				return result, err
			}
			if current.ParentIssueID != root.ID || current.ProjectID != root.ProjectID || issueguard.NormalizeTitle(current.Title) != issueguard.NormalizeTitle(item.Title) {
				return result, ErrHumanRequestConflict
			}
			createdByKey[item.Key] = id
		}
		decision, chosen := selected[item.Key]
		if !chosen {
			continue
		}
		delete(selected, item.Key)
		if item.ExistingIssueID != "" {
			continue
		}
		title := strings.TrimSpace(decision.Title)
		if title == "" {
			title = item.Title
		}
		key := issueguard.NormalizeTitle(title)
		if titles[key] {
			return result, ErrHumanRequestInput
		}
		if existing[key] {
			return result, ErrHumanRequestConflict
		}
		titles[key] = true
		deliverable, acceptance := item.Deliverable, item.Acceptance
		if decision.Deliverable != nil {
			deliverable = strings.TrimSpace(*decision.Deliverable)
		}
		if decision.Acceptance != nil {
			acceptance = strings.TrimSpace(*decision.Acceptance)
		}
		if !shortText(title, 180) || !shortText(deliverable, 800) || !shortText(acceptance, 800) || (decision.Start && item.Owner != "agent") {
			return result, ErrHumanRequestInput
		}
		params := IssueCreateParams{
			WorkspaceID: root.WorkspaceID, ProjectID: root.ProjectID, ParentIssueID: root.ID,
			Kind: "task", Status: issuestatus.Backlog, Priority: "none", Title: title,
			Description: pgtype.Text{String: deliverable + "\n\n- [ ] " + acceptance, Valid: true},
			CreatorType: "member", CreatorID: row.RecipientID,
		}
		if item.Owner == "agent" {
			params.AssigneeType = pgtype.Text{String: "agent", Valid: true}
			params.AssigneeID = row.AgentID
		} else if item.Owner == "member" {
			params.AssigneeType = pgtype.Text{String: "member", Valid: true}
			params.AssigneeID = row.RecipientID
		}
		if decision.Start {
			params.Status = issuestatus.Todo
		}
		opts := IssueCreateOpts{SuppressAutoStart: !decision.Start}
		created, err := issueService.createIssueInTx(ctx, tx, q, params, opts)
		if errors.Is(err, ErrActiveDuplicate) {
			// Never silently substitute an unreviewed task as a prerequisite.
			return result, ErrHumanRequestConflict
		}
		if err != nil {
			return result, err
		}
		createdByKey[item.Key] = created.Issue.ID
		for _, dependsOn := range item.DependsOn {
			dependency := createdByKey[dependsOn]
			if !dependency.Valid {
				return result, ErrHumanRequestInput
			}
			if err := AddIssueDeliveryBlocker(ctx, q, root.WorkspaceID, created.Issue.ID, dependency, "member", row.RecipientID); err != nil {
				return result, err
			}
		}
		result.created = append(result.created, requirementCreatedIssue{created, params, opts})
		result.IDs = append(result.IDs, util.UUIDToString(created.Issue.ID))
	}
	if len(selected) != 0 || len(result.IDs) == 0 {
		return result, ErrHumanRequestConflict
	}
	return result, nil
}
