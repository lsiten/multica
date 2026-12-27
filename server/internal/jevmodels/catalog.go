package jevmodels

import (
	"errors"
	"slices"

	"github.com/multica-ai/multica/server/pkg/protocol"
)

const (
	ModelID             = "Mapika/decider-2b"
	Revision            = protocol.MapikaDecider2BRevision
	Model4BID           = "Mapika/decider-4b"
	Revision4B          = protocol.MapikaDecider4BRevision
	LegacyRevision      = protocol.MapikaDecider2BLegacyRevision
	EngineVersion       = "1.10.0"
	legacyEngineVersion = "1.8.1"
)

var (
	ErrUnknownModel = errors.New("model is not registered; check and add the Hugging Face model first")
	ErrBusy         = errors.New("model has active work")
	ErrNotInstalled = errors.New("model is not installed; explicitly download it first")
	ErrClosed       = errors.New("model manager is closed")
)

type Model struct {
	ID            string   `json:"id"`
	Revision      string   `json:"revision"`
	EngineVersion string   `json:"engine_version"`
	License       string   `json:"license"`
	DownloadBytes int64    `json:"download_bytes"`
	Devices       []string `json:"devices"`
}

func (model Model) clone() Model {
	model.Devices = slices.Clone(model.Devices)
	return model
}

type modelFile struct {
	Name    string
	Size    int64
	SHA256  string
	GitSHA1 string
}

// Each manifest pins the text files at its exact Hub commit. The optional
// vision tower is outside the text-only SystemOne worker's input contract.
func textModel(id, revision, engine string, files ...modelFile) modelSpec {
	files = append(files,
		modelFile{"tokenizer_config.json", 1127, "171ecbe7ddae98d11840698f7df2b8d5b4722139db0f0620d3bbf429bd656250", ""},
		modelFile{"generation_config.json", 116, "62153eb6c69f2e1f426beaa8002b7186437e949c7588167085df14e10e9c0a73", ""},
		modelFile{"tokenizer.json", 19989325, "06b9509352d2af50381ab2247e083b80d32d5c0aba91c272ca9ff729b6a0e523", ""},
	)
	var size int64
	for _, f := range files {
		size += f.Size
	}
	return modelSpec{Model: Model{ID: id, Revision: revision, EngineVersion: engine, License: "apache-2.0", DownloadBytes: size, Devices: []string{"auto", "cpu", "mps", "cuda"}}, Files: files}
}

var (
	config2B    = modelFile{"config.json", 1790, "6cb8daca9fb653c61485ff7452fc068bacd5c27cbee659ecd24b47186b0d1b52", ""}
	template2B  = modelFile{"chat_template.jinja", 7755, "273d8e0e683b885071fb17e08d71e5f2a5ddfb5309756181681de4f5a1822d80", ""}
	legacyModel = textModel(ModelID, LegacyRevision, legacyEngineVersion, config2B, template2B,
		modelFile{"decider_config.json", 1240, "6e4891f2754a1c18a10f8dadb0c04e439e7f79fab0333d56641491bd4a05e722", ""},
		modelFile{"model.safetensors", 3763692048, "acaef2228b134dcdc20cad4ee79219482c927ec819aa3687b9b8a575c338817f", ""},
	)
	preferredModels = []modelSpec{
		textModel(ModelID, Revision, EngineVersion, config2B, template2B,
			modelFile{"decider_config.json", 1868, "bbe0f382362b23a5ab9115e23d01a1b0511bf334c9355092a3b4d2ea0ddb5e1d", ""},
			modelFile{"model.safetensors", 3763692048, "1265b014ce710ef219eb137792705bc0e15a59f1c68460cf26394ae5416876e1", ""},
		),
		textModel(Model4BID, Revision4B, EngineVersion,
			modelFile{"config.json", 1979, "63f47812d0f11118e4d252d2b3ad488707eb9287a11589f4fd382a1d31182724", ""},
			modelFile{"chat_template.jinja", 7756, "a4aee8afcf2e0711942cf848899be66016f8d14a889ff9ede07bca099c28f715", ""},
			modelFile{"decider_config.json", 2007, "574004c766731c3c6170768c2510f0416c0fd1794a03fbf74f05b8084ae30401", ""},
			modelFile{"model.safetensors", 8411558400, "e83c74cc305ef4643c61a3c44cb71ed03aef7560ece63a64c14c91875f5ea47e", ""},
		),
	}
)

func Catalog() []Model {
	models := make([]Model, 0, len(preferredModels)+1)
	for _, spec := range preferredModels {
		models = append(models, spec.Model.clone())
	}
	return append(models, legacyModel.Model.clone())
}

type Selection struct {
	ModelID  string
	Revision string
	Device   string
	// ExecutionIdentity is the negotiated execution identity the caller binds this
	// acquire to. It is optional: it is empty for legacy or pre-existing runs and
	// is never fabricated by the manager. When set, it propagates onto the
	// returned Lease so downstream JEV/gateway consumers can namespace by the
	// exact execution. Pre-existing runs keep an empty value; no identity is
	// invented to backfill them.
	ExecutionIdentity string
}

func (s Selection) validate() error {
	switch s.Device {
	case "auto", "cpu", "mps", "cuda":
		return nil
	default:
		return errors.New("unsupported model device")
	}
}
