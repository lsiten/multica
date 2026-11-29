package daemon

import (
	"context"
	"net/url"
	"time"
)

func (d *Daemon) reportTestDevicesLoop(ctx context.Context) {
	updates, unsubscribe := d.runtimeSet.Subscribe()
	defer unsubscribe()
	ticker := time.NewTicker(45 * time.Second)
	defer ticker.Stop()
	for {
		if runtimeIDs := d.allRuntimeIDs(); len(runtimeIDs) > 0 {
			observation := d.discoverTestDevices(ctx)
			if len(observation.Backends) > 0 && observation.Validate() == nil {
				for _, runtimeID := range runtimeIDs {
					requestCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
					path := "/api/daemon/runtimes/" + url.PathEscape(runtimeID) + "/test-device-discovery"
					err := d.client.postJSON(requestCtx, path, observation, nil)
					cancel()
					if err != nil && ctx.Err() == nil {
						d.logger.Debug("test device discovery report failed", "runtime_id", runtimeID, "error", err)
					}
				}
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		case <-updates:
		}
	}
}
