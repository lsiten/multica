// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { workspaceFileOperationSchema } from "@multica/core/types/workspace-file-operation";
import { ProjectFileOperationModal } from "./project-file-operation-modal";

const state = vi.hoisted((): { value?: string } => ({}));
vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  useState: (initial: string | boolean) => [
    typeof initial === "string" ? state.value ?? initial : initial,
    (value: string | boolean) => { if (typeof value === "string") state.value = value; },
  ],
}));
vi.mock("react-native", () => ({ Modal: "Modal", ScrollView: "ScrollView", View: "View" }));
vi.mock("react-native-safe-area-context", () => ({ SafeAreaView: "SafeAreaView" }));
vi.mock("@/components/ui/button", () => ({ Button: "Button" }));
vi.mock("@/components/ui/text", () => ({ Text: "Text" }));
vi.mock("@/components/ui/text-field", () => ({ TextField: "TextField" }));
vi.mock("@/lib/i18n", () => ({ useT: () => ({ t: (key: string) => key }) }));
vi.mock("@/data/project-file-operation", () => ({ mobileProjectFileOperationSchema: workspaceFileOperationSchema }));

describe("native project file path prompt", () => {
  beforeEach(() => { state.value = undefined; });

  it("cancels naming without sending an operation", () => {
    const onClose = vi.fn();
    const onSubmit = vi.fn();
    const screen = ProjectFileOperationModal({ action: { kind: "create_file" }, folder: "docs", onClose, onSubmit });
    const header = screen.props.children.props.children[0];

    header.props.children[1].props.onPress();

    expect(onClose).toHaveBeenCalledOnce();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("uses the selected file's stable ID when confirming a new path", () => {
    const fileId = "42bb8edb-72ed-41df-ae33-b744e9791b2d";
    const onSubmit = vi.fn();
    const props = {
      action: { kind: "move", path: "docs/note.txt", fileId } as const,
      folder: "docs",
      onClose: vi.fn(),
      onSubmit,
    };
    const first = ProjectFileOperationModal(props);
    const field = first.props.children.props.children[1].props.children[1];
    field.props.onChangeText("notes/note.txt");
    const second = ProjectFileOperationModal(props);
    const submit = second.props.children.props.children[1].props.children[3];

    submit.props.onPress();

    expect(onSubmit).toHaveBeenCalledExactlyOnceWith({
      kind: "move", path: "docs/note.txt", destination: "notes/note.txt", expected_file_id: fileId,
    });
  });
});
