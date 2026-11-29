package daemon

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/multica-ai/multica/server/internal/cli"
)

const (
	deviceNodeVersion   = "22.22.2"
	agentDevicePackage  = "agent-device@0.21.41"
	androidToolsVersion = "37.0.3"
)

type deviceCommand struct {
	executable string
	args       []string
}

func (d *Daemon) deviceToolsDirectory() (string, error) {
	root, err := cli.ProfileDir(d.cfg.Profile)
	if err != nil {
		return "", err
	}
	return filepath.Join(root, "device-tools"), nil
}

func npmPath(node string) string {
	if runtime.GOOS == "windows" {
		return filepath.Join(filepath.Dir(node), "node_modules", "npm", "bin", "npm-cli.js")
	}
	return filepath.Join(filepath.Dir(node), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js")
}

func nodeAt(root string) string {
	if runtime.GOOS == "windows" {
		return filepath.Join(root, "node.exe")
	}
	return filepath.Join(root, "bin", "node")
}

func (d *Daemon) findDeviceNode(ctx context.Context, needsNPM bool) string {
	var candidates []string
	if node, err := exec.LookPath("node"); err == nil {
		candidates = append(candidates, node)
	}
	if runtime.GOOS == "darwin" {
		candidates = append(candidates, "/opt/homebrew/bin/node", "/usr/local/bin/node", "/opt/homebrew/opt/node@22/bin/node", "/usr/local/opt/node@22/bin/node")
	}
	if home, err := os.UserHomeDir(); err == nil && runtime.GOOS != "windows" {
		versions, _ := filepath.Glob(filepath.Join(home, ".nvm", "versions", "node", "*", "bin", "node"))
		slices.Reverse(versions)
		candidates = append(candidates, versions...)
	}
	if root, err := d.deviceToolsDirectory(); err == nil {
		candidates = append(candidates, nodeAt(filepath.Join(root, "node-"+deviceNodeVersion)))
	}
	for _, node := range candidates {
		resolved, err := filepath.EvalSymlinks(node)
		if err != nil || !filepath.IsAbs(resolved) {
			continue
		}
		if needsNPM {
			if _, err := os.Stat(npmPath(resolved)); err != nil {
				continue
			}
		}
		probeCtx, stop := context.WithTimeout(ctx, time.Second)
		raw, err := exec.CommandContext(probeCtx, resolved, "--version").Output()
		stop()
		if err != nil {
			continue
		}
		pieces := strings.Split(strings.TrimPrefix(strings.TrimSpace(string(raw)), "v"), ".")
		if len(pieces) == 3 {
			major, majorErr := strconv.Atoi(pieces[0])
			minor, minorErr := strconv.Atoi(pieces[1])
			if majorErr == nil && minorErr == nil && ((major == 22 && minor >= 12) || major >= 24) {
				return resolved
			}
		}
	}
	return ""
}

func (d *Daemon) installDevicePackages(ctx context.Context, tool string, packages []string) error {
	root, err := d.deviceToolsDirectory()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(root, 0o700); err != nil {
		return err
	}
	node := d.findDeviceNode(ctx, true)
	if node == "" {
		destination := filepath.Join(root, "node-"+deviceNodeVersion)
		if err := installDeviceArchive(ctx, destination, nodeToolArchive()); err != nil {
			return err
		}
		node = nodeAt(destination)
	}
	staging, err := os.MkdirTemp(root, "npm-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(staging)
	if err := os.WriteFile(filepath.Join(staging, "package.json"), []byte(`{"name":"multica-device-tools","private":true}`), 0o600); err != nil {
		return err
	}
	npmConfig := filepath.Join(staging, "user.npmrc")
	if err := os.WriteFile(npmConfig, nil, 0o600); err != nil {
		return err
	}
	args := []string{npmPath(node), "install", "--save-exact", "--no-audit", "--no-fund", "--omit=dev",
		"--registry=https://registry.npmjs.org", "--userconfig=" + npmConfig, "--globalconfig=" + filepath.Join(staging, "global.npmrc")}
	command := exec.CommandContext(ctx, node, append(args, packages...)...)
	command.Dir = staging
	command.Env = deviceToolEnvironment(filepath.Dir(node))
	if err := command.Run(); err != nil {
		return fmt.Errorf("install %s from the npm registry: %w", tool, err)
	}
	return os.Rename(staging, filepath.Join(root, tool))
}

func deviceToolEnvironment(bin string) []string {
	env := agentDeviceEnvironment()
	// Go keeps the last value when an environment key occurs twice.
	return append(env, "PATH="+bin+string(os.PathListSeparator)+os.Getenv("PATH"))
}

func (d *Daemon) agentDeviceCommand(ctx context.Context) (deviceCommand, error) {
	if path, err := exec.LookPath("agent-device"); err == nil && filepath.IsAbs(path) {
		if runtime.GOOS != "windows" || strings.EqualFold(filepath.Ext(path), ".exe") {
			return deviceCommand{executable: path}, nil
		}
		script := filepath.Join(filepath.Dir(path), "node_modules", "agent-device", "bin", "agent-device.mjs")
		if _, err := os.Stat(script); err == nil {
			if node := d.findDeviceNode(ctx, false); node != "" {
				return deviceCommand{executable: node, args: []string{script}}, nil
			}
		}
	}
	root, err := d.deviceToolsDirectory()
	if err != nil {
		return deviceCommand{}, err
	}
	script := filepath.Join(root, agentDevicePackage, "node_modules", "agent-device", "bin", "agent-device.mjs")
	if _, err := os.Stat(script); err == nil {
		if node := d.findDeviceNode(ctx, false); node != "" {
			return deviceCommand{executable: node, args: []string{script}}, nil
		}
	}
	return deviceCommand{}, errors.New("install Agent Device in Settings → Runtime environments on the selected device runtime")
}

func (d *Daemon) testDeviceADB() string {
	if path := findTestDeviceADB(); path != "" {
		return path
	}
	root, err := d.deviceToolsDirectory()
	if err != nil {
		return ""
	}
	name := "adb"
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	path, _ := exec.LookPath(filepath.Join(root, "android-"+androidToolsVersion, name))
	return path
}
