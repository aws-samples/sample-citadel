/**
 * AppDetailView: another organisation's app is read-only for the platform
 * admin (CIT-657 PR 3). The header actions, the tabs' writes and the API key
 * actions are disabled with the reason; reads and navigation are not.
 */
import React from "react";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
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

import { appApiService } from "../../services/appApiService";
import { workflowApiService } from "../../services/workflowApiService";
import { executionApiService } from "../../services/executionApiService";
import { AppDetailView } from "../AppDetailView";

const REASON = "Read-only: belongs to another organisation";

const getApp = appApiService.getApp as jest.Mock;
const listExecutions = executionApiService.listExecutions as jest.Mock;
const getWorkflow = workflowApiService.getWorkflow as jest.Mock;

const baseApp = {
  appId: "app-1",
  orgId: "org-B",
  name: "Claims App",
  description: "",
  status: "DRAFT" as string,
  workflowIds: ["wf-1"],
  agentBindings: [],
  permissions: [{ permissionId: "p1", description: "read", actions: ["s3:Get*"], resources: ["*"] }],
  configSchema: null,
  configValues: JSON.stringify({ a: 1 }),
  createdBy: "creator-1",
  createdAt: "2024-01-01T00:00:00Z",
  updatedAt: "2024-01-01T00:00:00Z",
  version: 1,
};

const asUser = (role: string, organization: string | null, claim?: string | null) => {
  orgContext = {
    selectedOrganization: "All Organizations",
    canApproveExecutions: role === "admin",
    loading: false,
    isAdmin: role === "admin",
    organizationClaim: claim,
    currentUser: { userId: "u1", role, organization },
  };
};

async function open(app: Record<string, unknown> = {}) {
  getApp.mockResolvedValue({ ...baseApp, ...app });
  getWorkflow.mockResolvedValue({ workflowId: "wf-1", name: "Flow", status: "DRAFT", nodes: [] });
  listExecutions.mockResolvedValue({ items: [], nextToken: null });
  (appApiService.listAppApiKeys as jest.Mock).mockResolvedValue([
    { keyId: "k1", name: "prod", status: "ACTIVE", createdAt: "2024-01-01T00:00:00Z" },
  ]);
  (appApiService.getAppMetrics as jest.Mock).mockResolvedValue({
    totalRequests: 0, successRate: 0, avgLatencyMs: 0, p50: 0, p95: 0, p99: 0, errorRate: 0, timeSeries: [],
  });
  render(<AppDetailView appId="app-1" onBack={jest.fn()} onNavigate={jest.fn()} />);
  await screen.findByText("Claims App", { selector: "h1" });
}

beforeEach(() => {
  jest.clearAllMocks();
  tabsOnValueChange = null;
});

describe("AppDetailView: platform admin and another organisation's app", () => {
  it("disables the header actions of an org-B app for an org-A admin, with the reason", async () => {
    asUser("admin", "org-A", "org-A");
    await open();
    for (const button of [
      screen.getByTestId("submit-for-review"),
      screen.getByTestId("delete-app-button"),
    ]) {
      expect(button).toBeDisabled();
      expect(button).toHaveAccessibleDescription(REASON);
    }
    expect(screen.getByText(REASON)).toBeInTheDocument();
  });

  it("disables the tab writes: add agent, bind workflow, publish, unbind, add permission, edit values", async () => {
    asUser("admin", "org-A", "org-A");
    await open();
    await screen.findByRole("button", { name: "Publish Flow" });
    const names = [
      /Add Agent/, /Bind Workflow/, "Publish Flow", "Unbind Flow", /Add Permission/, /Edit/,
    ];
    for (const name of names) {
      for (const button of screen.getAllByRole("button", { name })) {
        expect(button).toBeDisabled();
      }
    }
    expect(screen.getByRole("button", { name: "Run Flow" })).toBeDisabled();
  });

  it("disables Create API Key and Revoke on a published org-B app", async () => {
    asUser("admin", "org-A", "org-A");
    await open({ status: "PUBLISHED", endpointUrl: "https://x", apiId: "api" });
    fireEvent.click(screen.getByRole("tab", { name: /API/ }));
    const revoke = await screen.findByRole("button", { name: "Revoke" });
    expect(revoke).toBeDisabled();
    expect(revoke).toHaveAccessibleDescription(REASON);
    expect(screen.getByRole("button", { name: /Create API Key/ })).toBeDisabled();
    expect(screen.getByRole("button", { name: /Unpublish$/ })).toBeDisabled();
  });

  it("locks the Admin Email save on an org-B app: Save is disabled and Enter writes nothing", async () => {
    asUser("admin", "org-A", "org-A");
    await open();
    const save = screen.getByRole("button", { name: "Save" });
    expect(save).toBeDisabled();
    expect(save).toHaveAccessibleDescription(REASON);
    const input = screen.getByPlaceholderText("admin@example.com");
    expect(input).toHaveAttribute("readonly");
    fireEvent.change(input, { target: { value: "ops@example.com" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await Promise.resolve();
    expect(appApiService.setAppConfigValues).not.toHaveBeenCalled();
  });

  it("leaves the Admin Email save enabled on an org-A app", async () => {
    asUser("admin", "org-A", "org-A");
    await open({ orgId: "org-A" });
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
    const input = screen.getByPlaceholderText("admin@example.com");
    expect(input).not.toHaveAttribute("readonly");
    fireEvent.change(input, { target: { value: "ops@example.com" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(appApiService.setAppConfigValues).toHaveBeenCalled());
  });

  it("leaves an org-A app fully enabled for an org-A admin", async () => {
    asUser("admin", "org-A", "org-A");
    await open({ orgId: "org-A" });
    expect(screen.getByTestId("submit-for-review")).toBeEnabled();
    expect(screen.getByTestId("delete-app-button")).toBeEnabled();
    for (const button of screen.getAllByRole("button", { name: /Add Agent/ })) {
      expect(button).toBeEnabled();
    }
    expect(screen.queryByText(REASON)).not.toBeInTheDocument();
  });

  it("makes the app read-only, with a notice, for an admin with no claim", async () => {
    asUser("admin", "Default", null);
    await open({ orgId: "Default" });
    expect(screen.getByTestId("delete-app-button")).toBeDisabled();
    for (const button of screen.getAllByRole("button", { name: /Add Agent/ })) {
      expect(button).toBeDisabled();
    }
    expect(screen.getByText(/An operator must assign a membership/)).toBeInTheDocument();
  });

  it("changes nothing for a developer", async () => {
    asUser("developer", "org-B", "org-B");
    getApp.mockResolvedValue({ ...baseApp, createdBy: "u1" });
    await open({ createdBy: "u1" });
    expect(screen.getByTestId("delete-app-button")).toBeEnabled();
    for (const button of screen.getAllByRole("button", { name: /Add Agent/ })) {
      expect(button).toBeEnabled();
    }
    expect(screen.queryByText(/Read-only/)).not.toBeInTheDocument();
  });
});
