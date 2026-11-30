package handler

import (
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"strconv"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/multica-ai/multica/server/internal/service"
)

func (h *Handler) deliveryService() service.ProjectDeliveryService {
	return service.ProjectDeliveryService{Queries: h.Queries, TxStarter: h.TxStarter}
}

func writeProjectDeliveryError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, service.ErrDeliveryInvalid):
		writeErrorCode(w, http.StatusBadRequest, "project_delivery_invalid", err.Error())
	case errors.Is(err, service.ErrDeliveryConflict):
		writeErrorCode(w, http.StatusConflict, "project_delivery_conflict", err.Error())
	case errors.Is(err, service.ErrDeliveryForbidden):
		writeErrorCode(w, http.StatusForbidden, "project_delivery_forbidden", err.Error())
	case errors.Is(err, pgx.ErrNoRows):
		writeError(w, http.StatusNotFound, "delivery batch not found")
	default:
		writeError(w, http.StatusInternalServerError, "could not read or update delivery batches")
	}
}

func (h *Handler) GetProjectDelivery(w http.ResponseWriter, r *http.Request) {
	project, member, ok := h.loadProjectScopeBindingTarget(w, r)
	if !ok {
		return
	}
	out, err := h.deliveryService().View(r.Context(), project, member)
	if err != nil {
		writeProjectDeliveryError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, out)
}

func (h *Handler) SaveProjectDelivery(w http.ResponseWriter, r *http.Request) {
	project, member, ok := h.loadProjectScopeBindingTarget(w, r)
	if !ok {
		return
	}
	if !service.CanManageProjectDelivery(project, member) || r.Header.Get("X-Actor-Source") == "task_token" {
		writeProjectDeliveryError(w, service.ErrDeliveryForbidden)
		return
	}
	var input service.SaveProjectDelivery
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 24<<10))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&input); err != nil {
		writeProjectDeliveryError(w, service.ErrDeliveryInvalid)
		return
	}
	out, err := h.deliveryService().Save(r.Context(), project, member, input)
	if err != nil {
		writeProjectDeliveryError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, out)
}

func (h *Handler) MoveProjectDelivery(w http.ResponseWriter, r *http.Request) {
	project, member, ok := h.loadProjectScopeBindingTarget(w, r)
	if !ok {
		return
	}
	if !service.CanManageProjectDelivery(project, member) || r.Header.Get("X-Actor-Source") == "task_token" {
		writeProjectDeliveryError(w, service.ErrDeliveryForbidden)
		return
	}
	var input service.MoveProjectDelivery
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8<<10))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&input); err != nil {
		writeProjectDeliveryError(w, service.ErrDeliveryInvalid)
		return
	}
	out, err := h.deliveryService().Move(r.Context(), project, member, input)
	if err != nil {
		writeProjectDeliveryError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, out)
}

func (h *Handler) ListProjectDeliveryHistory(w http.ResponseWriter, r *http.Request) {
	project, _, ok := h.loadProjectScopeBindingTarget(w, r)
	if !ok {
		return
	}
	id, ok := parseUUIDOrBadRequest(w, chi.URLParam(r, "batchId"), "batch id")
	if !ok {
		return
	}
	before := int64(math.MaxInt64)
	if raw := r.URL.Query().Get("before"); raw != "" {
		var err error
		before, err = strconv.ParseInt(raw, 10, 64)
		if err != nil || before < 1 {
			writeProjectDeliveryError(w, service.ErrDeliveryInvalid)
			return
		}
	}
	out, err := h.deliveryService().History(r.Context(), project, id, before)
	if err != nil {
		writeProjectDeliveryError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, out)
}
