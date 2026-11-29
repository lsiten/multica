package appium

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/multica-ai/multica/server/pkg/protocol"
)

const service = "http://127.0.0.1:4723"

var (
	ErrDriverUnavailable = errors.New("set up Appium for the selected test host in Settings → Runtime environments")
	ErrInvalidSession    = errors.New("the test host driver returned an invalid session")
	ErrTapTarget         = errors.New("the requested action does not identify one visible control")
	ErrDifferentApp      = errors.New("the authorized application is no longer in the foreground")
)

type Request struct {
	Platform        string
	NativeID        string
	Application     string
	ExpectedText    string
	TapText         string
	Capture         bool
	Scenario        *protocol.E2EScenario
	Progress        func(protocol.E2EActiveStep)
	AndroidActivity string
}

type Outcome struct {
	Found      bool
	Screenshot []byte
	Steps      []protocol.E2EStepResult
}

type Driver struct {
	client   *http.Client
	endpoint string
}

func New() Driver {
	return newDriver(service)
}

func NewOnLoopbackPort(port int) Driver {
	return newDriver("http://127.0.0.1:" + strconv.Itoa(port))
}

func newDriver(endpoint string) Driver {
	return Driver{endpoint: endpoint, client: &http.Client{
		Timeout:       22 * time.Second,
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse },
	}}
}

func (d Driver) Ready(ctx context.Context) bool {
	var status struct {
		Ready bool `json:"ready"`
	}
	return d.request(ctx, http.MethodGet, "/status", nil, &status) == nil && status.Ready
}

func (d Driver) Check(ctx context.Context, request Request) (outcome Outcome, err error) {
	openedAt := time.Now()
	caps, err := capabilities(request)
	if err != nil {
		return outcome, err
	}
	var session struct {
		SessionID string `json:"sessionId"`
	}
	if request.Scenario != nil && request.Progress != nil {
		request.Progress(protocol.E2EActiveStep{Index: 1, Total: len(request.Scenario.Steps) + 1, Kind: "launch"})
	}
	if err := d.request(ctx, http.MethodPost, "/session", map[string]map[string]map[string]any{
		"capabilities": {"alwaysMatch": caps},
	}, &session); err != nil {
		return outcome, err
	}
	if session.SessionID == "" || len(session.SessionID) > 128 || strings.ContainsAny(session.SessionID, "/\\?#") {
		return outcome, ErrInvalidSession
	}
	sessionPath := "/session/" + url.PathEscape(session.SessionID)
	defer func() {
		cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 4*time.Second)
		defer cancel()
		err = errors.Join(err, d.request(cleanup, http.MethodDelete, sessionPath, nil, nil))
	}()
	if request.Scenario != nil {
		return d.checkScenario(ctx, sessionPath, request, time.Since(openedAt))
	}
	if request.TapText != "" {
		matches, err := d.find(ctx, sessionPath, request, request.TapText, true)
		if err != nil {
			return outcome, err
		}
		if len(matches) != 1 || matches[0] == "" {
			return outcome, ErrTapTarget
		}
		if err := d.checkForeground(ctx, sessionPath, request); err != nil {
			return outcome, err
		}
		if err := d.request(ctx, http.MethodPost, sessionPath+"/element/"+url.PathEscape(matches[0])+"/click", map[string]string{}, nil); err != nil {
			return outcome, err
		}
	}
	readCtx, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	ticker := time.NewTicker(250 * time.Millisecond)
	defer ticker.Stop()
	for {
		matches, err := d.find(readCtx, sessionPath, request, request.ExpectedText, false)
		if err != nil {
			return outcome, err
		}
		if len(matches) > 0 {
			outcome.Found = true
			if request.Capture {
				outcome.Screenshot, err = d.captureElement(ctx, sessionPath, request, matches[0])
			}
			return outcome, err
		}
		select {
		case <-readCtx.Done():
			if ctx.Err() != nil {
				return outcome, ctx.Err()
			}
			return outcome, nil
		case <-ticker.C:
		}
	}
}

func (d Driver) captureElement(ctx context.Context, sessionPath string, request Request, element string) ([]byte, error) {
	if err := d.checkForeground(ctx, sessionPath, request); err != nil {
		return nil, err
	}
	var png string
	if err := d.request(ctx, http.MethodGet, elementPath(sessionPath, element)+"/screenshot", nil, &png); err != nil {
		return nil, err
	}
	data, err := base64.StdEncoding.DecodeString(png)
	if err != nil {
		return nil, err
	}
	if len(data) > protocol.MaxTestDeviceScreenshotBytes {
		return nil, errors.New("device screenshot exceeds the runtime transport limit")
	}
	return data, nil
}

func elementPath(session, id string) string {
	return session + "/element/" + url.PathEscape(id)
}

func capabilities(request Request) (map[string]any, error) {
	caps := map[string]any{"appium:newCommandTimeout": 20, "appium:noReset": true}
	switch request.Platform {
	case "android":
		caps["platformName"], caps["appium:automationName"] = "Android", "UiAutomator2"
		caps["appium:udid"], caps["appium:appPackage"] = request.NativeID, request.Application
		caps["appium:appActivity"] = request.AndroidActivity
	case "ios":
		caps["platformName"], caps["appium:automationName"] = "iOS", "XCUITest"
		caps["appium:udid"], caps["appium:bundleId"] = request.NativeID, request.Application
	case "windows":
		caps["platformName"], caps["appium:automationName"] = "Windows", "WinCore"
		caps["appium:app"] = request.Application
	case "macos":
		caps["platformName"], caps["appium:automationName"] = "mac", "Mac2"
		caps["appium:bundleId"] = request.Application
	default:
		return nil, ErrDriverUnavailable
	}
	return caps, nil
}

func (d Driver) checkForeground(ctx context.Context, path string, request Request) error {
	var application string
	switch request.Platform {
	case "android":
		if err := d.request(ctx, http.MethodPost, path+"/execute/sync", map[string]any{"script": "mobile: getCurrentPackage", "args": []any{}}, &application); err != nil {
			return err
		}
	case "ios":
		var info struct {
			BundleID string `json:"bundleId"`
		}
		if err := d.request(ctx, http.MethodPost, path+"/execute/sync", map[string]any{"script": "mobile: activeAppInfo", "args": []any{}}, &info); err != nil {
			return err
		}
		application = info.BundleID
	default:
		return nil
	}
	if application != request.Application {
		return ErrDifferentApp
	}
	return nil
}

func (d Driver) find(ctx context.Context, path string, request Request, text string, forTap bool) ([]string, error) {
	if err := d.checkForeground(ctx, path, request); err != nil {
		return nil, err
	}
	literal := xpathLiteral(text)
	match := fmt.Sprintf("@text=%[1]s or @label=%[1]s or @Name=%[1]s or @name=%[1]s or normalize-space(text())=%[1]s", literal)
	if request.Platform == "macos" {
		match += " or @title=" + literal
	}
	query := "//*[" + match + "]"
	if request.Platform == "ios" && forTap {
		// XCTest can expose both a button and its embedded text with the same label.
		query += "[not(ancestor::*[" + match + "])]"
	}
	if request.Platform == "android" {
		query += "[@package=" + xpathLiteral(request.Application) + "]"
	}
	var elements []struct {
		ID string `json:"element-6066-11e4-a52e-4f735466cecf"`
	}
	if err := d.request(ctx, http.MethodPost, path+"/elements", map[string]string{"using": "xpath", "value": query}, &elements); err != nil {
		return nil, err
	}
	matches := make([]string, 0, len(elements))
	for _, element := range elements {
		if element.ID == "" || strings.ContainsAny(element.ID, "/\\?#") || len(element.ID) > 256 {
			continue
		}
		var visible bool
		if err := d.request(ctx, http.MethodGet, path+"/element/"+url.PathEscape(element.ID)+"/displayed", nil, &visible); err != nil {
			return nil, err
		}
		if visible {
			matches = append(matches, element.ID)
		}
	}
	return matches, nil
}

func xpathLiteral(value string) string {
	parts := strings.Split(value, "'")
	for i := range parts {
		parts[i] = "'" + parts[i] + "'"
	}
	if len(parts) == 1 {
		return parts[0]
	}
	return "concat(" + strings.Join(parts, `,"'",`) + ")"
}

func (d Driver) request(ctx context.Context, method, path string, body, out any) error {
	var input io.Reader
	if body != nil {
		payload, err := json.Marshal(body)
		if err != nil {
			return err
		}
		input = bytes.NewReader(payload)
	}
	req, err := http.NewRequestWithContext(ctx, method, d.endpoint+path, input)
	if err != nil {
		return err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := d.client.Do(req)
	if err != nil {
		return fmt.Errorf("%w: %w", ErrDriverUnavailable, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("device driver rejected %s with status %d", method, resp.StatusCode)
	}
	if out == nil {
		return nil
	}
	var envelope struct {
		Value json.RawMessage `json:"value"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&envelope); err != nil {
		return err
	}
	return json.Unmarshal(envelope.Value, out)
}
