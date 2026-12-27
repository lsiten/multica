package jevmodels

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestCuratedRevisionsKeepSeparateCachesAndShareOnlyMatchingEngines(t *testing.T) {
	m := newTestManager(t)
	models := m.Catalog()
	if !reflect.DeepEqual(models, Catalog()) || len(models) != 3 {
		t.Fatalf("curated catalog: %+v", models)
	}
	for index, want := range []struct {
		id, revision, engine string
		bytes                int64
	}{
		{ModelID, Revision, "1.10.0", 3783694029},
		{Model4BID, Revision4B, "1.10.0", 8431560710},
		{ModelID, LegacyRevision, "1.8.1", 3783693401},
	} {
		model := models[index]
		if model.ID != want.id || model.Revision != want.revision || model.EngineVersion != want.engine || model.DownloadBytes != want.bytes {
			t.Fatalf("model %d: %+v", index, model)
		}
		status, err := m.Status(model.ID, model.Revision)
		if err != nil || status.Revision != want.revision || status.Installed || status.TotalBytes != want.bytes {
			t.Fatalf("unexpected model status: %+v, %v", status, err)
		}
		if _, err := m.Acquire(t.Context(), Selection{ModelID: model.ID, Revision: model.Revision}); !errors.Is(err, ErrNotInstalled) {
			t.Fatalf("acquire without an explicit install: %v", err)
		}
		if _, err := os.Stat(filepath.Join(m.cfg.RootDir, "engine-"+want.engine)); !os.IsNotExist(err) {
			t.Fatalf("inspection set up an engine for %s", want.revision)
		}
	}
	current, err := m.child(ModelID, []string{Revision})
	if err != nil {
		t.Fatal(err)
	}
	large, err := m.child(Model4BID, []string{Revision4B})
	if err != nil {
		t.Fatal(err)
	}
	if m.modelDir() != filepath.Join(m.cfg.RootDir, LegacyRevision) || m.engineDir() != filepath.Join(m.cfg.RootDir, "engine-1.8.1") ||
		current.engineDir() == m.engineDir() || current.engineDir() != large.engineDir() || current.cfg.RootDir == large.cfg.RootDir {
		t.Fatal("model caches or engine versions overlap")
	}
	for _, manager := range []*Manager{m, current, large} {
		if len(manager.files) != 7 || validateModelFiles(manager.files) != nil {
			t.Fatalf("incomplete text manifest: %+v", manager.files)
		}
		for _, file := range manager.files {
			if !sha256Pattern.MatchString(file.SHA256) || file.Size <= 0 {
				t.Fatalf("file was not pinned: %+v", file)
			}
		}
	}
	fakeReady(m)
	fakeReady(current)
	legacy, err := m.Acquire(t.Context(), Selection{ModelID: ModelID, Device: "cpu"})
	if err != nil {
		t.Fatal(err)
	}
	defer legacy.Release()
	latest, err := m.Acquire(t.Context(), Selection{ModelID: ModelID, Revision: Revision, Device: "cpu"})
	if err != nil {
		t.Fatal(err)
	}
	if legacy.manager != m || latest.manager != current || legacy.process == latest.process {
		t.Fatal("an implicit legacy lease changed model revisions")
	}
	latest.Release()
	if err := m.Remove(ModelID, Revision); err != nil {
		t.Fatal(err)
	}
	if err := m.Remove(ModelID, LegacyRevision); !errors.Is(err, ErrBusy) {
		t.Fatalf("removed the active legacy model: %v", err)
	}
}

func TestCatalogRetainsRegisteredEngineAndRecognizesNewlyCuratedRevision(t *testing.T) {
	root := t.TempDir()
	calls := []string{}
	files := hubFiles()
	customID, customRevision := "Example/registered", strings.Repeat("b", 40)
	custom, err := resolveHubModel(t.Context(), fixtureHub(t, customRevision, files, &calls), customID, "main")
	if err != nil {
		t.Fatal(err)
	}
	custom.Model.EngineVersion = legacyEngineVersion
	// The same revision could already be registered before its inclusion
	// in the built-in catalog. It must remain addressable exactly once.
	curated := preferredModels[1]
	curated.Model.EngineVersion = legacyEngineVersion
	registered := map[string]modelSpec{
		modelKey(customID, customRevision): custom,
		modelKey(Model4BID, Revision4B):    curated,
	}
	data, err := json.Marshal(registered)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "custom-models.json"), data, 0600); err != nil {
		t.Fatal(err)
	}
	key := sha256.Sum256([]byte(modelKey(customID, customRevision)))
	installed := filepath.Join(root, "models", hex.EncodeToString(key[:]), customRevision)
	if err := os.MkdirAll(installed, 0700); err != nil {
		t.Fatal(err)
	}
	files["installed.json"] = `{"engine_version":"1.8.1","revision":"` + customRevision + `"}`
	for name, content := range files {
		if err := os.WriteFile(filepath.Join(installed, name), []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
	}
	m, err := New(t.Context(), Config{RootDir: root, PythonPath: "missing-python-executable", PersistInstall: true})
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	if catalog := m.Catalog(); len(catalog) != 4 || catalog[1].EngineVersion != legacyEngineVersion || catalog[3].ID != customID {
		t.Fatalf("registration lost on upgrade: %+v", catalog)
	}
	if status, err := m.Status(customID, customRevision); err != nil || !status.Installed {
		t.Fatalf("existing installation was forgotten: %+v %v", status, err)
	}
	for id, revision := range map[string]string{customID: customRevision, Model4BID: Revision4B} {
		child, err := m.child(id, []string{revision})
		if err != nil || child.engineDir() != filepath.Join(root, "engine-1.8.1") {
			t.Fatalf("legacy engine lost for %s: %v", id, err)
		}
		model, err := m.Register(t.Context(), id, "main", fixtureHub(t, revision, hubFiles(), &calls))
		if err != nil || model.EngineVersion != legacyEngineVersion || model.Revision != revision {
			t.Fatalf("checking metadata changed a pinned installation: %+v %v", model, err)
		}
	}
	if _, err := m.Register(t.Context(), customID, strings.Repeat("e", 40), fixtureHub(t, customRevision, hubFiles(), &calls)); err == nil {
		t.Fatal("explicit revision was replaced by a different Hub commit")
	}
}

func TestEngineWheelPinsOnlySupportedReleases(t *testing.T) {
	for version, digest := range map[string]string{
		"1.10.0": "65f2e3134790994f891f605c0353381e4fb7cd1d331774cf1df39acfdd11484b",
		"1.8.1":  "ac9414054b29a44d34eae1b057844cf8f997e41cf2e8ee952320fb12ba35bb55",
	} {
		url, ok := engineWheel(version)
		if !ok || !strings.HasPrefix(url, "https://files.pythonhosted.org/packages/") ||
			!strings.HasSuffix(url, "/decider_ai-"+version+"-py3-none-any.whl#sha256="+digest) {
			t.Fatalf("unverified engine release: %q", version)
		}
	}
	if _, ok := engineWheel("latest"); ok {
		t.Fatal("an unpinned engine was accepted")
	}
}
