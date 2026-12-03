/**
 * AgentApps card menu: the Delete action.
 *
 * - shown for an admin and for the app's creator, hidden for anyone else
 * - opening the menu or choosing Delete does not open the app
 * - an APPROVED or PUBLISHED app asks for its name; a DRAFT does not
 * - after a delete the list is reloaded
 */
import React from "react";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";

type Kids = { children?: React.ReactNode };
type ButtonProps = React.ButtonHTMLAttributes<HTMLButtonElement>;
type InputProps = React.InputHTMLAttributes<HTMLInputElement>;

jest.mock("@/components/ui/badge", () => ({
  Badge: ({ children, className }: Kids & { className?: string }) =>
    React.createElement("span", { className }, children),
}));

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

jest.mock("@/components/ui/utils", () => ({
  cn: (...args: unknown[]) => args.filter(Boolean).join(" "),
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

// The real menu opens on pointer events and renders in a portal. A flat
// stand-in keeps these tests on our own behaviour.
jest.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children }: Kids) =>
    React.createElement("div", null, children),
  DropdownMenuTrigger: ({ children }: Kids) => children,
  DropdownMenuContent: ({
    children,
    onClick,
  }: Kids & { onClick?: React.MouseEventHandler }) =>
    React.createElement("div", { role: "menu", onClick }, children),
  DropdownMenuItem: ({
    children,
    onSelect,
  }: Kids & { onSelect?: () => void }) =>
    React.createElement(
      "button",
      { role: "menuitem", onClick: onSelect },
      children,
    ),
}));

jest.mock("@/components/PageContainer", () => ({
  PageContainer: ({ children }: Kids) =>
    React.createElement("div", null, children),
}));

jest.mock("@/components/SearchInput", () => ({
  SearchInput: (props: InputProps) => React.createElement("input", props),
}));

jest.mock("sonner", () => ({
  toast: { success: jest.fn(), warning: jest.fn(), error: jest.fn() },
}));

let orgContext: Record<string, unknown>;
jest.mock("@/contexts/OrganizationContext", () => ({
  useOrganization: () => orgContext,
}));

jest.mock("@/services/appApiService", () => ({
  appApiService: {
    listApps: jest.fn(),
    deleteApp: jest.fn(),
    unpublishApp: jest.fn(),
  },
}));

jest.mock("@/utils/appFilters", () => ({
  filterAppsBySearch: (apps: unknown[]) => apps,
  filterAppsByStatus: (apps: unknown[]) => apps,
}));

import { toast } from "sonner";
import { AgentApps } from "../AgentApps";
import { appApiService } from "../../services/appApiService";

const listApps = appApiService.listApps as jest.Mock;
const deleteApp = appApiService.deleteApp as jest.Mock;
const unpublishApp = appApiService.unpublishApp as jest.Mock;

const makeApp = (over: Record<string, unknown> = {}) => ({
  appId: "app-1",
  orgId: "org-1",
  name: "Claims App",
  description: "desc",
  status: "DRAFT",
  createdBy: "creator-1",
  workflowIds: ["wf-1"],
  agentBindings: [{ agentId: "a1" }, { agentId: "a2" }],
  updatedAt: "2024-01-01T00:00:00Z",
  ...over,
});

const asUser = (userId: string, isAdmin = false) => {
  orgContext = {
    selectedOrganization: "org-1",
    isAdmin,
    currentUser: { userId },
  };
};

const renderList = async (
  apps: Array<Record<string, unknown>>,
  onNavigate = jest.fn(),
) => {
  listApps.mockResolvedValue({ items: apps });
  render(<AgentApps onNavigate={onNavigate} />);
  await waitFor(() => expect(listApps).toHaveBeenCalled());
  await screen.findByText(String(apps[0].name));
  return onNavigate;
};

beforeEach(() => {
  jest.clearAllMocks();
  asUser("creator-1");
  deleteApp.mockResolvedValue({ success: true });
  unpublishApp.mockResolvedValue({ status: "DRAFT" });
});

describe("AgentApps: who sees Delete", () => {
  it("shows the actions menu to the creator", async () => {
    await renderList([makeApp()]);
    expect(
      screen.getByRole("button", { name: "Actions for Claims App" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("menuitem", { name: /Delete app/ }),
    ).toBeInTheDocument();
  });

  it("shows it to an admin who did not create the app", async () => {
    asUser("someone-else", true);
    await renderList([makeApp()]);
    expect(
      screen.getByRole("menuitem", { name: /Delete app/ }),
    ).toBeInTheDocument();
  });

  it("hides it from another member", async () => {
    asUser("someone-else");
    await renderList([makeApp()]);
    expect(
      screen.queryByRole("menuitem", { name: /Delete app/ }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Actions for/ }),
    ).not.toBeInTheDocument();
  });

  it("decides per card", async () => {
    await renderList([
      makeApp(),
      makeApp({ appId: "app-2", name: "Other App", createdBy: "x" }),
    ]);
    expect(
      screen.getAllByRole("menuitem", { name: /Delete app/ }),
    ).toHaveLength(1);
  });
});

describe("AgentApps: the menu does not open the app", () => {
  it("clicking the menu button does not navigate", async () => {
    const onNavigate = await renderList([makeApp()]);
    fireEvent.click(
      screen.getByRole("button", { name: "Actions for Claims App" }),
    );
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it("pressing Enter on the menu button does not navigate", async () => {
    const onNavigate = await renderList([makeApp()]);
    fireEvent.keyDown(
      screen.getByRole("button", { name: "Actions for Claims App" }),
      {
        key: "Enter",
      },
    );
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it("choosing Delete does not navigate and opens the dialog", async () => {
    const onNavigate = await renderList([makeApp()]);
    fireEvent.click(screen.getByRole("menuitem", { name: /Delete app/ }));
    expect(onNavigate).not.toHaveBeenCalled();
    expect(
      await screen.findByText(/Permanently delete "Claims App"/),
    ).toBeInTheDocument();
  });

  it("the card itself still opens the app", async () => {
    const onNavigate = await renderList([makeApp()]);
    fireEvent.click(screen.getByText("Claims App"));
    expect(onNavigate).toHaveBeenCalledWith("app-detail:app-1");
  });
});

describe("AgentApps: the delete flow", () => {
  it("deletes a DRAFT app with one click, reloads the list and confirms", async () => {
    deleteApp.mockResolvedValue({ success: true, warnings: ["note one"] });
    await renderList([makeApp()]);
    fireEvent.click(screen.getByRole("menuitem", { name: /Delete app/ }));
    fireEvent.click(await screen.findByRole("button", { name: /^Delete$/ }));

    await waitFor(() => expect(deleteApp).toHaveBeenCalledWith("app-1"));
    await waitFor(() => expect(listApps).toHaveBeenCalledTimes(2));
    expect(unpublishApp).not.toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalledWith("Deleted Claims App");
    expect(toast.warning).toHaveBeenCalledWith("note one");
    expect(screen.queryByTestId("dialog")).not.toBeInTheDocument();
  });

  it("passes the card's agent and workflow counts to the dialog", async () => {
    await renderList([makeApp()]);
    fireEvent.click(screen.getByRole("menuitem", { name: /Delete app/ }));
    expect(
      await screen.findByText(/1 workflow will be unbound/),
    ).toBeInTheDocument();
    expect(screen.getByText(/2 bound agents stay/)).toBeInTheDocument();
  });

  it("asks for the name of an APPROVED app", async () => {
    await renderList([makeApp({ status: "APPROVED" })]);
    fireEvent.click(screen.getByRole("menuitem", { name: /Delete app/ }));
    const confirm = await screen.findByRole("button", { name: /^Delete$/ });
    expect(confirm).toBeDisabled();

    fireEvent.change(screen.getByLabelText("Confirm app name"), {
      target: { value: "Claims App" },
    });
    expect(confirm).toBeEnabled();
  });

  it("unpublishes a PUBLISHED app, then deletes it", async () => {
    await renderList([makeApp({ status: "PUBLISHED" })]);
    fireEvent.click(screen.getByRole("menuitem", { name: /Delete app/ }));
    fireEvent.change(await screen.findByLabelText("Confirm app name"), {
      target: { value: "Claims App" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: /Unpublish and delete/ }),
    );

    await waitFor(() => expect(deleteApp).toHaveBeenCalledWith("app-1"));
    expect(unpublishApp.mock.invocationCallOrder[0]).toBeLessThan(
      deleteApp.mock.invocationCallOrder[0],
    );
  });

  it("keeps the list as it is when the delete is refused", async () => {
    deleteApp.mockRejectedValue(new Error("App app-1 is published"));
    await renderList([makeApp()]);
    fireEvent.click(screen.getByRole("menuitem", { name: /Delete app/ }));
    fireEvent.click(await screen.findByRole("button", { name: /^Delete$/ }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "App app-1 is published",
    );
    expect(listApps).toHaveBeenCalledTimes(1);
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("reloads the list when the dialog is cancelled after an unpublish", async () => {
    deleteApp.mockRejectedValue(new Error("Ledger unavailable"));
    await renderList([makeApp({ status: "PUBLISHED" })]);
    fireEvent.click(screen.getByRole("menuitem", { name: /Delete app/ }));
    fireEvent.change(await screen.findByLabelText("Confirm app name"), {
      target: { value: "Claims App" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: /Unpublish and delete/ }),
    );
    await screen.findByRole("alert");

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    await waitFor(() => expect(listApps).toHaveBeenCalledTimes(2));
  });

  it("does not reload when the dialog is cancelled without a change", async () => {
    await renderList([makeApp()]);
    fireEvent.click(screen.getByRole("menuitem", { name: /Delete app/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(listApps).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("dialog")).not.toBeInTheDocument();
  });
});
