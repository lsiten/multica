package main

import (
	"context"
	"fmt"
	"os"

	"github.com/spf13/cobra"

	"github.com/multica-ai/multica/server/internal/cli"
)

var issueRequirementCmd = &cobra.Command{
	Use:   "requirement <issue-id>",
	Short: "Show the requirement lifecycle of a requirement issue",
	Long: `Show the requirement lifecycle of a kind=requirement issue.

The response reports lifecycle_status (pending_confirm | confirmed), the
confirmed document revision, and whether there is an unconfirmed change (the
document was edited after the last confirmation). A kind=task issue has no
requirement row and returns 404.

Use --confirmed-document to read the approved Markdown used for delivery.
The agent submits confirmation, change review, and delivery acceptance using
"multica human-request create".`,
	Args: cobra.ExactArgs(1),
	RunE: runIssueRequirement,
}

func init() {
	issueRequirementCmd.Flags().String("output", "json", "Output format: table or json")
	issueRequirementCmd.Flags().Bool("confirmed-document", false, "Print the approved requirement document as Markdown")
	issueCmd.AddCommand(issueRequirementCmd)
}

func runIssueRequirement(cmd *cobra.Command, args []string) error {
	issueID := args[0]
	client, err := newAPIClient(cmd)
	if err != nil {
		return err
	}
	ctx, cancel := cli.APIContext(context.Background())
	defer cancel()

	if document, _ := cmd.Flags().GetBool("confirmed-document"); document {
		var lifecycle struct {
			ConfirmedRevision int64 `json:"confirmed_revision"`
		}
		if err := client.GetJSON(ctx, "/api/issues/"+issueID+"/requirement", &lifecycle); err != nil {
			return fmt.Errorf("read requirement: %w", err)
		}
		if lifecycle.ConfirmedRevision < 1 {
			return fmt.Errorf("requirement %s has no confirmed revision", issueID)
		}
		var snapshot struct {
			Content *string `json:"content"`
		}
		if err := client.GetJSON(ctx, fmt.Sprintf("/api/issues/%s/content-versions/%d", issueID, lifecycle.ConfirmedRevision), &snapshot); err != nil {
			return fmt.Errorf("read confirmed requirement document: %w", err)
		}
		if snapshot.Content == nil {
			return fmt.Errorf("confirmed document for %s is unavailable", issueID)
		}
		_, err := fmt.Fprintln(cmd.OutOrStdout(), *snapshot.Content)
		return err
	}

	var resp map[string]any
	if err := client.GetJSON(ctx, "/api/issues/"+issueID+"/requirement", &resp); err != nil {
		return fmt.Errorf("read requirement: %w", err)
	}
	if output, _ := cmd.Flags().GetString("output"); output != "table" {
		return cli.PrintJSON(os.Stdout, resp)
	}
	fmt.Fprintf(os.Stdout, "issue_id:          %s\n", strVal(resp, "issue_id"))
	fmt.Fprintf(os.Stdout, "lifecycle_status: %s\n", strVal(resp, "lifecycle_status"))
	if rev, ok := resp["confirmed_revision"]; ok && rev != nil {
		fmt.Fprintf(os.Stdout, "confirmed_revision: %v\n", rev)
	}
	if cb := strVal(resp, "confirmed_by"); cb != "" {
		fmt.Fprintf(os.Stdout, "confirmed_by:      %s\n", cb)
	}
	if when := strVal(resp, "confirmed_at"); when != "" {
		fmt.Fprintf(os.Stdout, "confirmed_at:      %s\n", when)
	}
	if unconfirmed, ok := resp["unconfirmed_change"]; ok {
		fmt.Fprintf(os.Stdout, "unconfirmed_change: %v\n", unconfirmed)
	}
	return nil
}
