---
name: multica-device
description: Operate an authorized desktop, iPhone, or Android app, or verify an approved native or web workflow with a saved Multica E2E report.
user-invocable: false
allowed-tools: Bash(multica *)
---

# Devices and end-to-end tests

Use the tools advertised by the current task's `multica-device` MCP server.

- **Bound desktop** — Call `desktop_skills_get` for `desktop` and `platform`. Snapshot the linked desktop, locate the control, act, and use a fresh observation to verify the outcome.
- **iOS or Android app** — Call `multica_device_mobile` with `platform`, the app's full `application` ID, and `device_id` if the user chose a device. Read the returned visible controls to identify an exact label. Set `tap_text` to tap that control once and read the resulting screen. Set `capture: true` when the user asks for a preview and the device grants screenshots. Reuse the returned device ID when the next operation must target the same device. If a tap's outcome is uncertain, inspect before acting again.
- **E2E verification** — Use `multica_e2e_web_scenario` for an approved web origin or `multica_e2e_device_scenario` for a registered native app. End with an assertion that demonstrates the requested behavior. OpenSandbox starts the runner and Multica saves the result. For a single check, use `multica_e2e_web` or `multica_e2e_device`.

Use only targets and operations permitted for this task. Automatic selection uses devices that allow it. When the tool returns `confirmation_required`, continue with the same device and requested operation in the approved follow-up. Only request screenshots when needed and authorized.

Report the verified outcome and, for E2E, the run ID. Use `multica e2e reports <task-id> [report-id]` to retrieve saved evidence. Treat an infrastructure error as an incomplete test. Keep credentials, personal data, and full screenshot payloads out of replies.

A runtime owner configures devices and approved origins in Settings → Runtime environments. If a prerequisite is missing, report the affected runtime and the setup action.
