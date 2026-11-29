package daemon

import (
	"bytes"
	"errors"
	"image/png"
	"io"
	"os"
	"regexp"
	"strconv"

	"github.com/multica-ai/multica/server/pkg/protocol"
)

var mobileRole = regexp.MustCompile(`^[a-z][a-z0-9-]{0,63}$`)

func mobilePreviewSelector(nodes []mobileSnapshotNode, fallback string) string {
	var control string
	for _, node := range nodes {
		if node.Label == "" || len(node.Label) > 512 || !mobileRole.MatchString(node.Kind) {
			continue
		}
		selector := "role=" + node.Kind + " label=" + strconv.Quote(node.Label)
		if node.Kind == "application" {
			return selector
		}
		if fallback != "" && node.Ref == fallback {
			control = selector
		}
	}
	return control
}

func readMobilePreviewPNG(path string) ([]byte, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, protocol.MaxTestDeviceScreenshotBytes+1))
	if err != nil {
		return nil, err
	}
	config, err := png.DecodeConfig(bytes.NewReader(data))
	if err != nil || len(data) > protocol.MaxTestDeviceScreenshotBytes || config.Width > 1600 || config.Height > 1600 {
		return nil, errors.New("invalid mobile preview PNG")
	}
	return data, nil
}
