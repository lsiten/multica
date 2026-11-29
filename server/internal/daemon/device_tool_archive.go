package daemon

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"time"
)

type deviceToolArchive struct {
	url       string
	digest    string
	directory string
}

var nodeToolDigests = map[string]string{
	"darwin-arm64": "db4b275b83736df67533529a18cc55de2549a8329ace6c7bcc68f8d22d3c9000",
	"darwin-x64":   "12a6abb9c2902cf48a21120da13f87fde1ed1b71a13330712949e8db818708ba",
	"linux-arm64":  "b2f3a96f31486bfc365192ad65ced14833ad2a3c2e1bcefec4846902f264fa28",
	"linux-x64":    "978978a635eef872fa68beae09f0aad0bbbae6757e444da80b570964a97e62a3",
	"win-arm64":    "380d375cf650c5a7f2ef3ce29ac6ea9a1c9d2ec8ea8e8391e1a34fd543886ab3",
	"win-x64":      "7c93e9d92bf68c07182b471aa187e35ee6cd08ef0f24ab060dfff605fcc1c57c",
}

var androidToolDigests = map[string]string{
	"darwin": "df21339b9371fef9b19264404338dc686f59a88a1dce634b963da344909001d6",
	"linux":  "214548146cadb2ca3508143d8a1d4be4c59de5bb837253e3ede89ed74cf450d1",
	"win":    "89d108360a3bf2924d3bea837239edaccc22fd6ff5befd3787c4348a9fe4f09d",
}

func nodeToolArchive() deviceToolArchive {
	arch := runtime.GOARCH
	if arch == "amd64" {
		arch = "x64"
	}
	osName, extension := runtime.GOOS, ".tar.gz"
	if osName == "windows" {
		osName, extension = "win", ".zip"
	}
	platform := osName + "-" + arch
	name := "node-v" + deviceNodeVersion + "-" + platform
	return deviceToolArchive{"https://nodejs.org/dist/v" + deviceNodeVersion + "/" + name + extension, nodeToolDigests[platform], name}
}

func androidToolsArchive() string {
	switch runtime.GOOS {
	case "darwin":
		return "darwin"
	case "linux":
		if runtime.GOARCH == "amd64" {
			return "linux"
		}
	case "windows":
		if runtime.GOARCH == "amd64" || runtime.GOARCH == "arm64" {
			return "win"
		}
	}
	return ""
}

func (d *Daemon) installAndroidTools(ctx context.Context) error {
	platform := androidToolsArchive()
	if platform == "" {
		return errDeviceSetupUnsupported
	}
	root, err := d.deviceToolsDirectory()
	if err != nil {
		return err
	}
	if err := installDeviceArchive(ctx, filepath.Join(root, "android-"+androidToolsVersion), deviceToolArchive{
		url:    "https://dl.google.com/android/repository/platform-tools_r" + androidToolsVersion + "-" + platform + ".zip",
		digest: androidToolDigests[platform], directory: "platform-tools",
	}); err != nil {
		return err
	}
	if d.testDeviceADB() == "" {
		return errors.New("Android Platform Tools installation did not provide ADB")
	}
	return nil
}

func installDeviceArchive(ctx context.Context, destination string, artifact deviceToolArchive) error {
	if artifact.digest == "" {
		return errDeviceSetupUnsupported
	}
	if err := os.MkdirAll(filepath.Dir(destination), 0o700); err != nil {
		return err
	}
	staging, err := os.MkdirTemp(filepath.Dir(destination), "extract-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(staging)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, artifact.url, nil)
	if err != nil {
		return err
	}
	client := http.Client{Timeout: 2 * time.Minute}
	response, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("download device toolchain: %w", err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return fmt.Errorf("device toolchain download returned HTTP %d", response.StatusCode)
	}
	archive := filepath.Join(staging, "archive")
	file, err := os.OpenFile(archive, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	digest := sha256.New()
	const maxSize = 100 << 20
	size, copyErr := io.Copy(io.MultiWriter(file, digest), io.LimitReader(response.Body, maxSize+1))
	if err := errors.Join(copyErr, file.Close()); err != nil {
		return err
	}
	if size > maxSize || hex.EncodeToString(digest.Sum(nil)) != artifact.digest {
		return errors.New("device toolchain download did not match its pinned checksum")
	}
	tar, err := exec.LookPath("tar")
	if err != nil {
		return errors.New("tar is required to unpack the device toolchain")
	}
	command := exec.CommandContext(ctx, tar, "-xf", archive, "-C", staging)
	command.Env = agentDeviceEnvironment()
	if err := command.Run(); err != nil {
		return fmt.Errorf("extract device toolchain: %w", err)
	}
	return os.Rename(filepath.Join(staging, artifact.directory), destination)
}
