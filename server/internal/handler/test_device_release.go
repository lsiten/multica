package handler

import "github.com/jackc/pgx/v5/pgtype"

type deviceReleaseWaiters struct {
	ch    chan struct{}
	count int
}

type deviceReleaseSubscription struct {
	relay     *localReviewRelay
	workspace pgtype.UUID
}

func (relay *localReviewRelay) subscribeDeviceRelease(workspace pgtype.UUID) deviceReleaseSubscription {
	relay.mu.Lock()
	defer relay.mu.Unlock()
	if relay.deviceReleases == nil {
		relay.deviceReleases = make(map[pgtype.UUID]*deviceReleaseWaiters)
	}
	waiters := relay.deviceReleases[workspace]
	if waiters == nil {
		waiters = &deviceReleaseWaiters{ch: make(chan struct{})}
		relay.deviceReleases[workspace] = waiters
	}
	waiters.count++
	return deviceReleaseSubscription{relay: relay, workspace: workspace}
}

func (subscription deviceReleaseSubscription) signal() <-chan struct{} {
	subscription.relay.mu.Lock()
	defer subscription.relay.mu.Unlock()
	return subscription.relay.deviceReleases[subscription.workspace].ch
}

func (subscription deviceReleaseSubscription) close() {
	relay := subscription.relay
	relay.mu.Lock()
	defer relay.mu.Unlock()
	waiters := relay.deviceReleases[subscription.workspace]
	waiters.count--
	if waiters.count == 0 {
		delete(relay.deviceReleases, subscription.workspace)
	}
}

func (relay *localReviewRelay) notifyDeviceRelease(workspace pgtype.UUID) {
	relay.mu.Lock()
	defer relay.mu.Unlock()
	if waiters := relay.deviceReleases[workspace]; waiters != nil {
		close(waiters.ch)
		waiters.ch = make(chan struct{})
	}
}
