/**
 * DeleteAppDialog: confirmation rules and the unpublish-then-delete flow.
 *
 * - DRAFT, REJECTED and DEPRECATED apps are deleted with one click.
 * - APPROVED, PENDING_APPROVAL and PUBLISHED apps need the name typed back.
 * - A PUBLISHED app is unpublished first. If that fails, or returns
 *   warnings, the delete does not run until the person confirms again.
 * - In-flight executions only warn.
 */
import React from "react";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";

type Kids = { children?: React.ReactNode };
type ButtonProps = React.ButtonHTMLAttributes<HTMLButtonElement>;
type InputProps = React.InputHTMLAttributes<HTMLInputElement>;

jest.mock("@/components/ui/button", () => ({
  Button: ({ children, onClick, disabled, className, ...props }: ButtonProps) =>
    React.createElement(
      "button",
      { onClick, disabled, className, ...props },
      children,
    ),
}));

jest.mock("@/components/ui/input", () => ({
  Input: (props: InputProps) => React.createElement("input", props),
}));

jest.mock("@/components/ui/dialog", () => ({
  Dialog: ({ children, open }: Kids & { open?: boolean }) =>
    open
      ? React.createElement("div", { "data-testid": "dialog" }, children)
      : null,
  DialogContent: ({ children }: Kids) =>
    React.createElement("div", null, children),
  DialogHeader: ({ children }: Kids) =>
    React.createElement("div", null, children),
  DialogTitle: ({ children }: Kids) =>
    React.createElement("h2", null, children),
  DialogDescription: ({ children }: Kids) =>
    React.createElement("p", null, children),
  DialogFooter: ({ children }: Kids) =>
    React.createElement("div", null, children),
}));

jest.mock("@/services/appApiService", () => ({
  appApiService: {
    deleteApp: jest.fn(),
    unpublishApp: jest.fn(),
  },
}));

import { appApiService } from "../../services/appApiService";
import { DeleteAppDialog, type DeleteAppTarget } from "../DeleteAppDialog";

const deleteApp = appApiService.deleteApp as jest.Mock;
const unpublishApp = appApiService.unpublishApp as jest.Mock;

const target = (over: Partial<DeleteAppTarget> = {}): DeleteAppTarget => ({
  appId: "app-1",
  name: "Claims App",
  status: "DRAFT",
  agentCount: 0,
  workflowCount: 0,
  ...over,
});

function setup(
  app: DeleteAppTarget | null,
  extra: { inFlightExecutions?: number } = {},
) {
  const onDeleted = jest.fn();
  const onClose = jest.fn();
  const view = render(
    <DeleteAppDialog
      app={app}
      onDeleted={onDeleted}
      onClose={onClose}
      {...extra}
    />,
  );
  return { onDeleted, onClose, ...view };
}

const confirmButton = (name: RegExp) => screen.getByRole("button", { name });
const nameInput = () => screen.getByLabelText("Confirm app name");

beforeEach(() => {
  jest.clearAllMocks();
  deleteApp.mockResolvedValue({ success: true, message: "deleted" });
  unpublishApp.mockResolvedValue({ appId: "app-1", status: "DRAFT" });
});

describe("DeleteAppDialog: closed and open", () => {
  it("renders nothing when there is no app", () => {
    setup(null);
    expect(screen.queryByTestId("dialog")).not.toBeInTheDocument();
  });

  it("names the app and says the delete cannot be undone", () => {
    setup(target());
    expect(
      screen.getByText(/Permanently delete "Claims App"/),
    ).toBeInTheDocument();
    expect(screen.getByText(/cannot be undone/)).toBeInTheDocument();
  });

  it("lists the workflows that are unbound and the agents that stay", () => {
    setup(target({ workflowCount: 2, agentCount: 3 }));
    expect(
      screen.getByText(/2 workflows will be unbound from the app/),
    ).toBeInTheDocument();
    expect(screen.getByText(/3 bound agents stay/)).toBeInTheDocument();
  });

  it("uses the singular for one workflow and one agent", () => {
    setup(target({ workflowCount: 1, agentCount: 1 }));
    expect(
      screen.getByText(/1 workflow will be unbound from the app/),
    ).toBeInTheDocument();
    expect(screen.getByText(/1 bound agent stays/)).toBeInTheDocument();
  });

  it("omits the workflow and agent lines when the app has none", () => {
    setup(target());
    expect(screen.queryByText(/will be unbound/)).not.toBeInTheDocument();
    expect(screen.queryByText(/bound agent/)).not.toBeInTheDocument();
  });

  it("suggests deprecating instead", () => {
    setup(target());
    expect(screen.getByText(/Deprecating the app instead/)).toBeInTheDocument();
  });
});

describe("DeleteAppDialog: type-the-name confirmation", () => {
  it.each(["DRAFT", "REJECTED", "DEPRECATED"])(
    "a %s app needs no typed name and Delete is enabled",
    (status) => {
      setup(target({ status }));
      expect(
        screen.queryByLabelText("Confirm app name"),
      ).not.toBeInTheDocument();
      expect(confirmButton(/^Delete$/)).toBeEnabled();
    },
  );

  it.each(["APPROVED", "PENDING_APPROVAL", "PUBLISHED"])(
    "a %s app asks for the name and keeps Delete disabled until it matches",
    (status) => {
      setup(target({ status }));
      const confirm = confirmButton(
        status === "PUBLISHED" ? /Unpublish and delete/ : /^Delete$/,
      );
      expect(nameInput()).toBeInTheDocument();
      expect(confirm).toBeDisabled();

      fireEvent.change(nameInput(), { target: { value: "Claims" } });
      expect(confirm).toBeDisabled();

      fireEvent.change(nameInput(), { target: { value: "claims app" } });
      expect(confirm).toBeDisabled();

      fireEvent.change(nameInput(), { target: { value: "Claims App" } });
      expect(confirm).toBeEnabled();
    },
  );

  it("ignores surrounding spaces in the typed name", () => {
    setup(target({ status: "APPROVED" }));
    fireEvent.change(nameInput(), { target: { value: "  Claims App " } });
    expect(confirmButton(/^Delete$/)).toBeEnabled();
  });

  it("does not delete while the name does not match", () => {
    setup(target({ status: "APPROVED" }));
    fireEvent.change(nameInput(), { target: { value: "nope" } });
    fireEvent.click(confirmButton(/^Delete$/));
    expect(deleteApp).not.toHaveBeenCalled();
  });
});

describe("DeleteAppDialog: deleting an unpublished app", () => {
  it("calls deleteApp only, then reports the server's warnings", async () => {
    deleteApp.mockResolvedValue({
      success: true,
      warnings: ["2 executions of this app's workflows are still in progress"],
    });
    const { onDeleted } = setup(target());

    fireEvent.click(confirmButton(/^Delete$/));

    await waitFor(() => expect(onDeleted).toHaveBeenCalledTimes(1));
    expect(onDeleted).toHaveBeenCalledWith([
      "2 executions of this app's workflows are still in progress",
    ]);
    expect(deleteApp).toHaveBeenCalledWith("app-1");
    expect(unpublishApp).not.toHaveBeenCalled();
  });

  it("passes an empty list when the server sends no warnings", async () => {
    deleteApp.mockResolvedValue({ success: true, warnings: null });
    const { onDeleted } = setup(target());
    fireEvent.click(confirmButton(/^Delete$/));
    await waitFor(() => expect(onDeleted).toHaveBeenCalledWith([]));
  });

  it("shows the error and stays open when the server refuses", async () => {
    deleteApp.mockRejectedValue(
      new Error("Access denied: requires owner role"),
    );
    const { onDeleted, onClose } = setup(target());

    fireEvent.click(confirmButton(/^Delete$/));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Access denied: requires owner role",
    );
    expect(onDeleted).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(confirmButton(/^Delete$/)).toBeEnabled();
  });

  it("shows the server's message when success is false", async () => {
    deleteApp.mockResolvedValue({ success: false, message: "App not found" });
    const { onDeleted } = setup(target());

    fireEvent.click(confirmButton(/^Delete$/));

    expect(await screen.findByRole("alert")).toHaveTextContent("App not found");
    expect(onDeleted).not.toHaveBeenCalled();
  });

  it("falls back to a generic message when success is false without one", async () => {
    deleteApp.mockResolvedValue({ success: false });
    setup(target());
    fireEvent.click(confirmButton(/^Delete$/));
    expect(await screen.findByRole("alert")).toHaveTextContent("Delete failed");
  });

  it("disables both buttons and shows progress while deleting", async () => {
    let finish!: (v: unknown) => void;
    deleteApp.mockReturnValue(new Promise((r) => (finish = r)));
    setup(target());

    fireEvent.click(confirmButton(/^Delete$/));

    expect(
      await screen.findByRole("button", { name: /Deleting/ }),
    ).toBeDisabled();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
    finish({ success: true });
  });

  it("Cancel closes without a change", () => {
    const { onClose } = setup(target());
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalledWith(false);
  });
});

describe("DeleteAppDialog: a published app is unpublished first", () => {
  const published = () =>
    target({ status: "PUBLISHED", workflowCount: 1, agentCount: 2 });

  const typeName = () =>
    fireEvent.change(nameInput(), { target: { value: "Claims App" } });

  it("says it will unpublish, and calls unpublish before delete", async () => {
    const { onDeleted } = setup(published());
    expect(
      screen.getByText(/It is unpublished first: the API endpoint is deleted/),
    ).toBeInTheDocument();

    typeName();
    fireEvent.click(confirmButton(/Unpublish and delete/));

    await waitFor(() => expect(onDeleted).toHaveBeenCalled());
    expect(unpublishApp).toHaveBeenCalledWith("app-1");
    expect(deleteApp).toHaveBeenCalledWith("app-1");
    expect(unpublishApp.mock.invocationCallOrder[0]).toBeLessThan(
      deleteApp.mock.invocationCallOrder[0],
    );
  });

  it("does not delete when the unpublish fails, and keeps the dialog open", async () => {
    unpublishApp.mockRejectedValue(new Error("Access denied"));
    const { onDeleted, onClose } = setup(published());

    typeName();
    fireEvent.click(confirmButton(/Unpublish and delete/));

    expect(await screen.findByRole("alert")).toHaveTextContent("Access denied");
    expect(deleteApp).not.toHaveBeenCalled();
    expect(onDeleted).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("does not delete when the unpublish answer is still PUBLISHED", async () => {
    unpublishApp.mockResolvedValue({ appId: "app-1", status: "PUBLISHED" });
    setup(published());

    typeName();
    fireEvent.click(confirmButton(/Unpublish and delete/));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      /still published/,
    );
    expect(deleteApp).not.toHaveBeenCalled();
  });

  it("stops on unpublish warnings and deletes only after a second confirmation", async () => {
    unpublishApp.mockResolvedValue({
      appId: "app-1",
      status: "DRAFT",
      warnings: ["Failed to delete API Gateway: timeout"],
    });
    const { onDeleted } = setup(published());

    typeName();
    fireEvent.click(confirmButton(/Unpublish and delete/));

    expect(
      await screen.findByText(/Failed to delete API Gateway: timeout/),
    ).toBeInTheDocument();
    expect(deleteApp).not.toHaveBeenCalled();

    // The name is still required: the app was approved when the dialog opened.
    expect(nameInput()).toHaveValue("Claims App");
    fireEvent.click(confirmButton(/Delete anyway/));

    await waitFor(() => expect(onDeleted).toHaveBeenCalled());
    expect(unpublishApp).toHaveBeenCalledTimes(1);
    expect(deleteApp).toHaveBeenCalledTimes(1);
  });

  it("does not unpublish again when the delete failed after a good unpublish", async () => {
    deleteApp
      .mockRejectedValueOnce(new Error("Ledger unavailable"))
      .mockResolvedValueOnce({ success: true });
    const { onDeleted } = setup(published());

    typeName();
    fireEvent.click(confirmButton(/Unpublish and delete/));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Ledger unavailable",
    );

    fireEvent.click(confirmButton(/^Delete$/));

    await waitFor(() => expect(onDeleted).toHaveBeenCalled());
    expect(unpublishApp).toHaveBeenCalledTimes(1);
    expect(deleteApp).toHaveBeenCalledTimes(2);
  });

  it("tells the host the app changed when the dialog is cancelled after an unpublish", async () => {
    deleteApp.mockRejectedValue(new Error("Ledger unavailable"));
    const { onClose } = setup(published());

    typeName();
    fireEvent.click(confirmButton(/Unpublish and delete/));
    await screen.findByRole("alert");

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalledWith(true);
  });

  it("shows Unpublishing while the unpublish runs", async () => {
    let finish!: (v: unknown) => void;
    unpublishApp.mockReturnValue(new Promise((r) => (finish = r)));
    setup(published());

    typeName();
    fireEvent.click(confirmButton(/Unpublish and delete/));

    expect(
      await screen.findByRole("button", { name: /Unpublishing/ }),
    ).toBeDisabled();
    finish({ status: "DRAFT" });
  });
});

describe("DeleteAppDialog: running executions", () => {
  it("warns with the count and still allows the delete", () => {
    setup(target(), { inFlightExecutions: 3 });
    expect(screen.getByTestId("delete-app-inflight-warning")).toHaveTextContent(
      "3 executions of this app's workflows are still running",
    );
    expect(confirmButton(/^Delete$/)).toBeEnabled();
  });

  it("uses the singular for one execution", () => {
    setup(target(), { inFlightExecutions: 1 });
    expect(screen.getByTestId("delete-app-inflight-warning")).toHaveTextContent(
      "1 execution of this app's workflows is still running",
    );
  });

  it("shows no warning when none are running", () => {
    setup(target(), { inFlightExecutions: 0 });
    expect(
      screen.queryByTestId("delete-app-inflight-warning"),
    ).not.toBeInTheDocument();
  });
});

describe("DeleteAppDialog: state is per app", () => {
  it("clears the typed name and error when a different app is shown", async () => {
    deleteApp.mockRejectedValue(new Error("boom"));
    const onDeleted = jest.fn();
    const onClose = jest.fn();
    const { rerender } = render(
      <DeleteAppDialog
        app={target({ status: "APPROVED" })}
        onDeleted={onDeleted}
        onClose={onClose}
      />,
    );
    fireEvent.change(nameInput(), { target: { value: "Claims App" } });
    fireEvent.click(confirmButton(/^Delete$/));
    await screen.findByRole("alert");

    rerender(
      <DeleteAppDialog
        app={target({ appId: "app-2", name: "Other", status: "APPROVED" })}
        onDeleted={onDeleted}
        onClose={onClose}
      />,
    );

    await waitFor(() =>
      expect(screen.queryByRole("alert")).not.toBeInTheDocument(),
    );
    expect(nameInput()).toHaveValue("");
    expect(confirmButton(/^Delete$/)).toBeDisabled();
  });
});
