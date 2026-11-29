package cli

import (
	"context"
	"encoding/json"

	"github.com/multica-ai/multica/server/pkg/protocol"
)

// PostDeviceOperation continues an explicitly pending admission window with
// the same task and request. Transport failures can have unknown effects.
func (c *APIClient) PostDeviceOperation(ctx context.Context, path string, body any, out *json.RawMessage) error {
	for ctx.Err() == nil {
		var response json.RawMessage
		if _, err := c.PostJSONWithHeaders(ctx, path, body, map[string]string{protocol.TestDeviceWaitHeader: "continue"}, &response); err != nil {
			return err
		}
		var state struct {
			Status string `json:"status"`
		}
		if json.Unmarshal(response, &state) != nil || state.Status != protocol.TestDevicePending {
			*out = response
			return nil
		}
	}
	return ctx.Err()
}
