package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/multica-ai/multica/server/pkg/protocol"
)

func (d *Daemon) inspectMobileDevice(ctx context.Context, device protocol.TestDeviceObservation, action protocol.TestDeviceAction, progress func(protocol.TestDeviceActionProgress)) ([]protocol.TestDeviceControl, error) {
	command, err := d.agentDeviceCommand(ctx)
	if err != nil {
		return nil, err
	}
	bin := filepath.Dir(command.executable)
	if adb := d.testDeviceADB(); adb != "" {
		bin += string(os.PathListSeparator) + filepath.Dir(adb)
	}
	return runMobileAppOperation(ctx, command, deviceToolEnvironment(bin), device, action, progress)
}

func runMobileAppOperation(ctx context.Context, driver deviceCommand, env []string, device protocol.TestDeviceObservation, action protocol.TestDeviceAction, progress func(protocol.TestDeviceActionProgress)) ([]protocol.TestDeviceControl, error) {
	var selector string
	switch {
	case device.Platform == "ios" && (device.Backend == protocol.TestDeviceApple || device.Backend == protocol.TestDeviceSimulator):
		selector = "--udid"
	case device.Platform == "android" && device.Backend == protocol.TestDeviceAndroid:
		selector = "--serial"
	default:
		return nil, errors.New("the selected runtime cannot inspect this mobile device")
	}
	app, tapText := action.Application, action.TapText
	if !mobileAppID.MatchString(app) || device.NativeID == "" || strings.HasPrefix(device.NativeID, "-") {
		return nil, errors.New("invalid mobile app or device identity")
	}
	dir, err := os.MkdirTemp("", "multica-mobile-")
	if err != nil {
		return nil, errors.New("could not prepare mobile inspection")
	}
	defer os.RemoveAll(dir)
	flags := []string{"--platform", device.Platform, selector, device.NativeID, "--session", filepath.Base(dir), "--json", "--no-record"}
	run := func(ctx context.Context, args ...string) (json.RawMessage, error) {
		deadline, _ := ctx.Deadline()
		budget := time.Until(deadline).Milliseconds()
		if budget < 1 {
			return nil, context.DeadlineExceeded
		}
		args = append(args, flags...)
		args = append(args, "--timeout", strconv.FormatInt(budget, 10))
		commandArgs := append(append([]string(nil), driver.args...), args...)
		cmd := exec.CommandContext(ctx, driver.executable, commandArgs...)
		cmd.Dir = dir
		cmd.Env = env
		cmd.WaitDelay = time.Second
		var output mobileCommandOutput
		cmd.Stdout = &output
		if err := cmd.Run(); err != nil {
			return nil, errors.New("Agent Device failed to " + args[0] + " on the selected device")
		}
		var envelope struct {
			Success bool            `json:"success"`
			Data    json.RawMessage `json:"data"`
		}
		if json.Unmarshal(output.Bytes(), &envelope) != nil || !envelope.Success {
			return nil, errors.New("Agent Device did not confirm " + args[0])
		}
		return envelope.Data, nil
	}
	defer func() {
		cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 4*time.Second)
		defer cancel()
		_, _ = run(cleanup, "close")
	}()
	// Leave time to close this request's own session before its reservation expires.
	actionCtx, cancel := context.WithTimeout(ctx, 42*time.Second)
	defer cancel()
	steps := action.MobileSteps()
	publish := func(index int, screenshot []byte) {
		if progress != nil {
			progress(protocol.TestDeviceActionProgress{
				Step: protocol.E2EActiveStep{Index: index, Total: len(steps), Kind: steps[index-1]}, Screenshot: screenshot,
			})
		}
	}
	capture := func(nodes []mobileSnapshotNode, fallback string) []byte {
		if !action.Capture || progress == nil {
			return nil
		}
		selector := mobilePreviewSelector(nodes, fallback)
		if selector == "" {
			return nil
		}
		frameCtx, stop := context.WithTimeout(actionCtx, 4*time.Second)
		defer stop()
		path := filepath.Join(dir, "preview.png")
		defer os.Remove(path)
		if _, err := run(frameCtx, "screenshot", "--out", path, "--crop-on", selector, "--scale", "0.55"); err != nil {
			return nil
		}
		data, err := readMobilePreviewPNG(path)
		if err != nil {
			return nil
		}
		return data
	}
	publish(1, nil)
	if _, err = run(actionCtx, "open", app); err != nil {
		return nil, err
	}
	publish(2, nil)
	snapshot, err := run(actionCtx, "snapshot", "-i")
	if err != nil {
		return nil, err
	}
	nodes, err := mobileSnapshotNodes(snapshot, device.Platform, app)
	if err != nil {
		return nil, err
	}
	if tapText == "" {
		publish(2, capture(nodes, ""))
		return mobileVisibleControls(nodes), nil
	}
	ref, err := mobileTapTarget(nodes, tapText)
	if err != nil {
		return nil, err
	}
	publish(3, capture(nodes, ref))
	// Cropping can take another accessibility snapshot and expire the reference.
	if action.Capture && progress != nil {
		snapshot, err = run(actionCtx, "snapshot", "-i")
		if err != nil {
			return nil, err
		}
		nodes, err = mobileSnapshotNodes(snapshot, device.Platform, app)
		if err != nil {
			return nil, err
		}
		ref, err = mobileTapTarget(nodes, tapText)
		if err != nil {
			return nil, err
		}
	}
	if _, err = run(actionCtx, "press", "@"+ref, "--settle"); err != nil {
		return nil, errors.New("Agent Device could not confirm the tap; inspect the app before retrying")
	}
	snapshot, err = run(actionCtx, "snapshot", "-i")
	if err != nil {
		return nil, errors.New("the tap was sent but the resulting screen could not be read")
	}
	nodes, err = mobileSnapshotNodes(snapshot, device.Platform, app)
	if err != nil {
		return nil, errors.New("the tap was sent but the resulting screen is outside the authorized app")
	}
	publish(3, capture(nodes, ""))
	return mobileVisibleControls(nodes), nil
}

func agentDeviceEnvironment() []string {
	var env []string
	for _, key := range []string{"PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "TMPDIR", "TEMP", "TMP", "SystemRoot", "USERPROFILE", "LOCALAPPDATA", "DEVELOPER_DIR", "ANDROID_HOME", "ANDROID_SDK_ROOT", "JAVA_HOME"} {
		if value, ok := os.LookupEnv(key); ok {
			env = append(env, key+"="+value)
		}
	}
	return env
}

type mobileCommandOutput struct{ buffer bytes.Buffer }

func (b *mobileCommandOutput) Bytes() []byte { return b.buffer.Bytes() }

func (b *mobileCommandOutput) Write(p []byte) (int, error) {
	if b.buffer.Len()+len(p) > 2<<20 {
		return 0, errors.New("mobile inspection output exceeds its limit")
	}
	return b.buffer.Write(p)
}

type mobileSnapshotNode struct {
	Ref                string `json:"ref"`
	Label              string `json:"label"`
	Kind               string `json:"kind"`
	BundleID           string `json:"bundleId"`
	SystemBar          string `json:"systemBar"`
	InteractionBlocked string `json:"interactionBlocked"`
	Password           bool   `json:"password"`
	KeyboardOwned      bool   `json:"keyboardOwned"`
}

func mobileSnapshotNodes(raw []byte, platform, application string) ([]mobileSnapshotNode, error) {
	var snapshot struct {
		AppBundleID string               `json:"appBundleId"`
		Nodes       []mobileSnapshotNode `json:"nodes"`
	}
	if json.Unmarshal(raw, &snapshot) != nil || snapshot.Nodes == nil {
		return nil, errors.New("Agent Device did not return a mobile accessibility snapshot")
	}
	if platform == "ios" && snapshot.AppBundleID != application {
		return nil, errors.New("the iOS snapshot does not belong to the selected app")
	}
	visible := snapshot.Nodes[:0]
	androidAppSeen := false
	for _, node := range snapshot.Nodes {
		androidAppSeen = androidAppSeen || node.BundleID == application
		if (node.BundleID != application && (platform == "android" || node.BundleID != "")) ||
			node.Password || node.KeyboardOwned || node.SystemBar != "" || node.InteractionBlocked != "" {
			continue
		}
		node.Label = strings.TrimSpace(node.Label)
		visible = append(visible, node)
	}
	if platform == "android" && !androidAppSeen {
		return nil, errors.New("the Android snapshot does not contain the selected app")
	}
	return visible, nil
}

var (
	mobileAppID      = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]*(\.[A-Za-z0-9][A-Za-z0-9_-]*)+$`)
	mobileElementRef = regexp.MustCompile(`^e[0-9]{1,6}$`)
)

func mobileTapTarget(nodes []mobileSnapshotNode, label string) (string, error) {
	ref := ""
	for _, node := range nodes {
		if node.Kind == "application" || node.Kind == "window" || node.Label != label || !mobileElementRef.MatchString(node.Ref) {
			continue
		}
		if ref != "" {
			return "", errors.New("more than one visible control matches the requested label")
		}
		ref = node.Ref
	}
	if ref == "" {
		return "", errors.New("the requested label did not identify a visible control")
	}
	return ref, nil
}

func mobileVisibleControls(nodes []mobileSnapshotNode) []protocol.TestDeviceControl {
	controls := make([]protocol.TestDeviceControl, 0)
	seen := make(map[protocol.TestDeviceControl]struct{})
	for _, node := range nodes {
		control := protocol.TestDeviceControl{Kind: node.Kind, Label: node.Label}
		if len(control.Label) == 0 || len(control.Label) > 512 || len(control.Kind) == 0 || len(control.Kind) > 64 {
			continue
		}
		if _, duplicate := seen[control]; duplicate {
			continue
		}
		controls = append(controls, control)
		seen[control] = struct{}{}
		if len(controls) == protocol.MaxTestDeviceControls {
			break
		}
	}
	return controls
}
