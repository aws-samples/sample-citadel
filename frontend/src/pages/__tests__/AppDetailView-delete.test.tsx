/**
 * AppDetailView: the Delete action in the header.
 *
 * - shown to an admin and to the creator, hidden from anyone else
 * - DRAFT: one click. APPROVED / PENDING_APPROVAL / PUBLISHED: type the name
 * - PUBLISHED: unpublish, then delete
 * - warns about executions that are still running (from the loaded list)
 * - returns to the list after the delete; reloads the app if only the
 *   unpublish went through
 */
import React from "react";
import {
  render,
  screen,
  fireEvent,
  waitFor,
  within,
} from "@testing-library/react";
import "@testing-library/jest-dom";

type Kids = { children?: React.ReactNode };
type ButtonProps = React.ButtonHTMLAttributes<HTMLButtonElement>;
type InputProps = React.InputHTMLAttributes<HTMLInputElement>;
type TextareaProps = React.TextareaHTMLAttributes<HTMLTextAreaElement>;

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

let tabsOnValueChange: ((v: string) => void) | null = null;
jest.mock("@/components/ui/tabs", () => ({
  Tabs: ({
    children,
    value,
    onValueChange,
  }: Kids & { value?: string; onValueChange?: (v: string) => void }) => {
    tabsOnValueChange = onValueChange ?? null;
    return React.createElement(
      "div",
      { "data-testid": "tabs", "data-value": value },
      children,
    );
  },
  TabsList: ({ children }: Kids) =>
    React.createElement("div", { role: "tablist" }, children),
  TabsTrigger: ({
    children,
    value,
    className,
  }: Kids & { value?: string; className?: string }) =>
    React.createElement(
      "button",
      {
        role: "tab",
        "data-value": value,
        className,
        onClick: () => tabsOnValueChange?.(value ?? ""),
      },
      children,
    ),
  TabsContent: ({ children, value }: Kids & { value?: string }) =>
    React.createElement(
      "div",
      { role: "tabpanel", "data-tab": value },
      children,
    ),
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

jest.mock("@/components/ui/textarea", () => ({
  Textarea: (props: TextareaProps) => React.createElement("textarea", props),
}));

jest.mock("@/components/ui/input", () => ({
  Input: (props: InputProps) => React.createElement("input", props),
}));

jest.mock("@/components/ModelOverrideSelect", () => ({
  ModelOverrideSelect: () => null,
}));

let orgContext: Record<string, unknown>;
jest.mock("@/contexts/OrganizationContext", () => ({
  useOrganization: () => orgContext,
}));

jest.mock("sonner", () => ({
  toast: { error: jest.fn(), success: jest.fn(), warning: jest.fn() },
}));

jest.mock("@/services/appApiService", () => ({
  appApiService: {
    getApp: jest.fn(),
    updateApp: jest.fn(),
    removeAppComponent: jest.fn(),
    unbindWorkflowFromApp: jest.fn(),
    bindWorkflowToApp: jest.fn(),
    setAppConfigValues: jest.fn(),
    addAppComponent: jest.fn(),
    updateAgentBinding: jest.fn(),
    publishApp: jest.fn(),
    unpublishApp: jest.fn(),
    deleteApp: jest.fn(),
    listAppApiKeys: jest.fn(),
    getAppMetrics: jest.fn(),
    createAppApiKey: jest.fn(),
    revokeAppApiKey: jest.fn(),
  },
}));

jest.mock("@/services/workflowApiService", () => ({
  workflowApiService: { getWorkflow: jest.fn(), listWorkflows: jest.fn() },
}));

jest.mock("@/services/executionApiService", () => ({
  executionApiService: {
    listExecutions: jest.fn(),
    startExecution: jest.fn(),
    cancelExecution: jest.fn(),
    pauseExecution: jest.fn(),
    approveExecution: jest.fn(),
    denyExecution: jest.fn(),
  },
}));

jest.mock("@/services/agentConfigService", () => ({
  agentConfigService: { listAgentConfigs: jest.fn().mockResolvedValue([]) },
}));

jest.mock("@/services/server", () => ({
  default: {
    subscribe: jest.fn().mockReturnValue(jest.fn()),
    query: jest.fn(),
    mutate: jest.fn(),
  },
}));

jest.mock("@/hooks/useExecutionSubscription", () => ({
  useExecutionSubscription: jest.fn(() => ({ events: [] })),
}));

jest.mock("@/services/replayService", () => ({
  replayService: { getByExecution: jest.fn() },
}));

jest.mock("recharts", () => ({
  ResponsiveContainer: ({ children }: Kids) =>
    React.createElement("div", null, children),
  LineChart: ({ children }: Kids) => React.createElement("div", null, children),
  AreaChart: ({ children }: Kids) => React.createElement("div", null, children),
  Line: () => null,
  Area: () => null,
  XAxis: () => null,
  YAxis: () => null,
  CartesianGrid: () => null,
  Tooltip: () => null,
}));

import { toast } from "sonner";
import { appApiService } from "../../services/appApiService";
import { workflowApiService } from "../../services/workflowApiService";
import { executionApiService } from "../../services/executionApiService";
import { AppDetailView } from "../AppDetailView";

const getApp = appApiService.getApp as jest.Mock;
const deleteApp = appApiService.deleteApp as jest.Mock;
const unpublishApp = appApiService.unpublishApp as jest.Mock;
const listExecutions = executionApiService.listExecutions as jest.Mock;

const baseApp = {
  appId: "app-1",
  orgId: "org-1",
  name: "Claims App",
  description: "",
  status: "DRAFT" as string,
  workflowIds: ["wf-1", "wf-2"],
  agentBindings: [
    {
      agentId: "a1",
      name: "Agent",
      status: "READY",
      addedAt: "2024-01-01T00:00:00Z",
    },
  ],
  permissions: [],
  configSchema: null,
  configValues: null,
  createdBy: "creator-1",
  createdAt: "2024-01-01T00:00:00Z",
  updatedAt: "2024-01-01T00:00:00Z",
  version: 1,
};

const execution = (executionId: string, status: string) => ({
  executionId,
  workflowId: "wf-1",
  status,
  startedAt: "2024-06-01T00:00:00Z",
  approvalRequests: [],
});

const asUser = (userId: string, isAdmin = false) => {
  orgContext = {
    selectedOrganization: "org-1",
    canApproveExecutions: false,
    loading: false,
    isAdmin,
    currentUser: { userId },
  };
};

const onBack = jest.fn();

async function open(
  app: Record<string, unknown> = {},
  executions: Array<Record<string, unknown>> = [],
) {
  getApp.mockResolvedValue({ ...baseApp, ...app });
  // One list per workflow, as the real service returns.
  listExecutions.mockImplementation(async (workflowId: string) => ({
    items: executions.filter((e) => e.workflowId === workflowId),
    nextToken: null,
  }));
  render(
    <AppDetailView appId="app-1" onBack={onBack} onNavigate={jest.fn()} />,
  );
  await screen.findByText("Claims App", { selector: "h1" });
}

const deleteButton = () => screen.getByTestId("delete-app-button");
// The header also has a Delete button, so look inside the dialog.
const inDialog = () => within(screen.getByTestId("dialog"));
const confirm = (name: RegExp) => inDialog().getByRole("button", { name });
const findInDialog = async (name: RegExp) => {
  await screen.findByTestId("dialog");
  return inDialog().getByRole("button", { name });
};
const typeName = (value = "Claims App") =>
  fireEvent.change(screen.getByLabelText("Confirm app name"), {
    target: { value },
  });

beforeEach(() => {
  jest.clearAllMocks();
  tabsOnValueChange = null;
  asUser("creator-1");
  (workflowApiService.getWorkflow as jest.Mock).mockResolvedValue({
    workflowId: "wf-1",
    name: "Wf",
    status: "PUBLISHED",
    nodes: [{ id: "n1" }],
  });
  (appApiService.listAppApiKeys as jest.Mock).mockResolvedValue([]);
  (appApiService.getAppMetrics as jest.Mock).mockResolvedValue({
    totalRequests: 0,
    successCount: 0,
    clientErrorCount: 0,
    serverErrorCount: 0,
    p50Latency: 0,
    p95Latency: 0,
    p99Latency: 0,
    timeSeries: [],
  });
  deleteApp.mockResolvedValue({ success: true });
  unpublishApp.mockResolvedValue({ status: "DRAFT" });
});

describe("AppDetailView — Delete visibility", () => {
  it("shows Delete to the creator", async () => {
    await open();
    expect(deleteButton()).toBeInTheDocument();
  });

  it("shows Delete to an admin who did not create the app", async () => {
    asUser("someone-else", true);
    await open();
    expect(deleteButton()).toBeInTheDocument();
  });

  it("hides Delete from another member", async () => {
    asUser("someone-else");
    await open();
    expect(screen.queryByTestId("delete-app-button")).not.toBeInTheDocument();
  });

  it.each([
    "DRAFT",
    "PENDING_APPROVAL",
    "APPROVED",
    "REJECTED",
    "DEPRECATED",
    "PUBLISHED",
  ])("shows Delete for a %s app", async (status) => {
    await open({ status });
    expect(deleteButton()).toBeInTheDocument();
  });
});

describe("AppDetailView — Delete flow", () => {
  it("lists the impact from the loaded app when Delete is clicked", async () => {
    await open();
    fireEvent.click(deleteButton());
    expect(
      await screen.findByText(/Permanently delete "Claims App"/),
    ).toBeInTheDocument();
    expect(screen.getByText(/2 workflows will be unbound/)).toBeInTheDocument();
    expect(screen.getByText(/1 bound agent stays/)).toBeInTheDocument();
  });

  it("deletes a DRAFT app with one click and returns to the list", async () => {
    deleteApp.mockResolvedValue({ success: true, warnings: ["heads up"] });
    await open();
    fireEvent.click(deleteButton());
    fireEvent.click(await findInDialog(/^Delete$/));

    await waitFor(() => expect(onBack).toHaveBeenCalledTimes(1));
    expect(deleteApp).toHaveBeenCalledWith("app-1");
    expect(unpublishApp).not.toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalledWith("Deleted Claims App");
    expect(toast.warning).toHaveBeenCalledWith("heads up");
  });

  it.each(["APPROVED", "PENDING_APPROVAL"])(
    "a %s app needs the name typed before it can be deleted",
    async (status) => {
      await open({ status });
      fireEvent.click(deleteButton());
      const button = await findInDialog(/^Delete$/);
      expect(button).toBeDisabled();

      typeName("wrong");
      expect(button).toBeDisabled();
      typeName();
      expect(button).toBeEnabled();

      fireEvent.click(button);
      await waitFor(() => expect(deleteApp).toHaveBeenCalledWith("app-1"));
      expect(unpublishApp).not.toHaveBeenCalled();
    },
  );

  it("a PUBLISHED app is unpublished and then deleted", async () => {
    await open({
      status: "PUBLISHED",
      endpointUrl: "https://x",
      apiId: "api-1",
    });
    fireEvent.click(deleteButton());
    expect(
      await screen.findByText(/It is unpublished first/),
    ).toBeInTheDocument();

    typeName();
    fireEvent.click(confirm(/Unpublish and delete/));

    await waitFor(() => expect(onBack).toHaveBeenCalled());
    expect(unpublishApp).toHaveBeenCalledWith("app-1");
    expect(deleteApp).toHaveBeenCalledWith("app-1");
    expect(unpublishApp.mock.invocationCallOrder[0]).toBeLessThan(
      deleteApp.mock.invocationCallOrder[0],
    );
  });

  it("does not leave the page when the server refuses", async () => {
    deleteApp.mockRejectedValue(
      new Error(
        "App app-1 is published (an API Gateway endpoint is still attached)",
      ),
    );
    await open();
    fireEvent.click(deleteButton());
    fireEvent.click(await findInDialog(/^Delete$/));

    expect(await screen.findByRole("alert")).toHaveTextContent("is published");
    expect(onBack).not.toHaveBeenCalled();
  });

  it("reloads the app when the dialog is cancelled after only the unpublish went through", async () => {
    deleteApp.mockRejectedValue(new Error("Ledger unavailable"));
    await open({ status: "PUBLISHED" });
    fireEvent.click(deleteButton());
    typeName();
    fireEvent.click(await findInDialog(/Unpublish and delete/));
    await screen.findByRole("alert");
    expect(getApp).toHaveBeenCalledTimes(1);

    fireEvent.click(confirm(/^Cancel$/));

    await waitFor(() => expect(getApp).toHaveBeenCalledTimes(2));
    expect(onBack).not.toHaveBeenCalled();
  });

  it("does not reload when the dialog is cancelled untouched", async () => {
    await open();
    fireEvent.click(deleteButton());
    fireEvent.click(await findInDialog(/^Cancel$/));
    expect(getApp).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("dialog")).not.toBeInTheDocument();
  });
});

describe("AppDetailView — Delete warns about running executions", () => {
  it("counts executions that are not finished, from the loaded list", async () => {
    await open({}, [
      execution("e1", "running"),
      execution("e2", "awaiting_approval"),
      execution("e3", "pending"),
      execution("e4", "completed"),
      execution("e5", "FAILED"),
      execution("e6", "cancelled"),
    ]);
    await waitFor(() => expect(listExecutions).toHaveBeenCalled());

    fireEvent.click(deleteButton());

    expect(
      await screen.findByTestId("delete-app-inflight-warning"),
    ).toHaveTextContent(
      "3 executions of this app's workflows are still running",
    );
    // A warning, never a block.
    expect(confirm(/^Delete$/)).toBeEnabled();
  });

  it("shows no warning when every execution is finished", async () => {
    await open({}, [execution("e1", "completed"), execution("e2", "failed")]);
    await waitFor(() => expect(listExecutions).toHaveBeenCalled());

    fireEvent.click(deleteButton());

    await screen.findByText(/Permanently delete/);
    expect(
      screen.queryByTestId("delete-app-inflight-warning"),
    ).not.toBeInTheDocument();
  });
});
