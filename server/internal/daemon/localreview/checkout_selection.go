package localreview

import (
	"context"
	"errors"
	"io"
	"os"
)

type checkoutSelectionKey struct {
	cache, parentID, path string
	maxBytes              int64
}

var checkoutSelections reviewMemo[checkoutSelectionKey, string]

// SelectCheckoutFile prepares one file from a caller-authorized, pinned parent
// version. The caller owns the cache read lease and renews the returned version.
func (s *BlobStore) SelectCheckoutFile(ctx context.Context, parentID string, parent ReviewVersion, path string) (ReviewVersion, string, error) {
	key := checkoutSelectionKey{cache: s.root.Name(), parentID: parentID, path: path, maxBytes: s.maxBytes}
	if id, found := checkoutSelections.get(key); found {
		selected, err := s.loadCheckoutSelection(ctx, id)
		if err == nil {
			return selected, id, nil
		}
		if !errors.Is(err, os.ErrNotExist) {
			return ReviewVersion{}, "", err
		}
	}
	selected, err := s.captureCheckoutFile(ctx, parent, path)
	if err != nil {
		return ReviewVersion{}, "", err
	}
	id, err := s.SaveVersion(ctx, selected)
	preview := selected.Files[0].Preview
	if err == nil && (preview == "text" || preview == "binary") {
		checkoutSelections.put(key, id)
	}
	return selected, id, err
}

func (s *BlobStore) loadCheckoutSelection(ctx context.Context, id string) (ReviewVersion, error) {
	selected, err := s.LoadVersion(ctx, id)
	if err != nil {
		return ReviewVersion{}, err
	}
	if len(selected.Files) != 1 {
		return ReviewVersion{}, ErrInvalidReviewVersion
	}
	file := selected.Files[0]
	missing := false
	for _, blob := range []*BlobRef{file.Old, file.New} {
		if blob == nil {
			continue
		}
		// consume verifies size and digest even when there is no output reader.
		err := s.consume(ctx, *blob, func(io.Reader) error { return nil })
		if errors.Is(err, os.ErrNotExist) {
			missing = true
		} else if err != nil {
			return ReviewVersion{}, err
		}
	}
	if missing {
		return ReviewVersion{}, os.ErrNotExist
	}
	return selected, nil
}
