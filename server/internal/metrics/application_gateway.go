package metrics

import (
	"time"

	"github.com/prometheus/client_golang/prometheus"
)

type ApplicationGatewayMetrics struct {
	stage   *prometheus.HistogramVec
	active  prometheus.Gauge
	sockets *prometheus.CounterVec
}

func NewApplicationGatewayMetrics() *ApplicationGatewayMetrics {
	return &ApplicationGatewayMetrics{
		stage: prometheus.NewHistogramVec(prometheus.HistogramOpts{
			Name:    "multica_application_gateway_stage_seconds",
			Help:    "Duration of application gateway stages in seconds.",
			Buckets: []float64{.001, .005, .01, .025, .05, .1, .25, .5, 1, 2, 5, 15, 30},
		}, []string{"stage", "outcome"}),
		active: prometheus.NewGauge(prometheus.GaugeOpts{
			Name: "multica_application_gateway_active_requests",
			Help: "Authorized requests currently being forwarded to application runtimes.",
		}),
		sockets: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "multica_application_gateway_socket_events_total",
			Help: "Application runtime socket lifecycle events.",
		}, []string{"channel", "event"}),
	}
}

func (m *ApplicationGatewayMetrics) Collectors() []prometheus.Collector {
	return []prometheus.Collector{m.stage, m.active, m.sockets}
}

func (m *ApplicationGatewayMetrics) ObserveStage(stage, outcome string, elapsed time.Duration) {
	if m != nil {
		m.stage.WithLabelValues(stage, outcome).Observe(elapsed.Seconds())
	}
}

func (m *ApplicationGatewayMetrics) BeginRequest() func() {
	if m == nil {
		return func() {}
	}
	m.active.Inc()
	return m.active.Dec
}

func (m *ApplicationGatewayMetrics) RecordSocket(channel, event string) {
	if m != nil {
		m.sockets.WithLabelValues(channel, event).Inc()
	}
}
