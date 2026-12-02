/**
 * AppDetailView: a manifest write that conflicts with another writer
 * (`app_manifest_conflict:`, thrown by the backend when the per-app lock stays
 * held, or the registry reports a concurrent change) offers a Retry prompt
 * instead of replacing the page with a generic failure.
 */
import React from "react";
import {
  render,
  screen,
  fireEvent,
  waitFor,
  act,
} from "@testing-library/react";
import "@testing-library/jest-dom";
import { toast } from "sonner";
import { appApiService } from "../../services/appApiService";
import { workflowApiService } from "../../services/workflowApiService";

jest.mock("sonner", () => ({
  toast: {
    error: jest.fn(),
    success: jest.fn(),
    info: jest.fn(),
    warning: jest.fn(),
  },
}));

type P = React.PropsWithChildren<Record<string, unknown>>;

jest.mock("@/components/ui/badge", () => ({
  Badge: ({ children, className }: P) =>
    React.createElement("span", { className: className as string }, children),
}));

jest.mock("@/components/ui/button", () => ({
  Button: ({ children, onClick, disabled, className, ...props }: P) =>
    React.createElement(
      "button",
      {
        onClick: onClick as React.MouseEventHandler,
        disabled: disabled as boolean,
        className: className as string,
        ...props,
      },
      children,
    ),
}));

let tabsOnValueChange: ((v: string) => void) | null = null;
jest.mock("@/components/ui/tabs", () => ({
  Tabs: ({ children, value, onValueChange }: P) => {
    tabsOnValueChange = onValueChange as (v: string) => void;
    return React.createElement(
      "div",
      { "data-testid": "tabs", "data-value": value as string },
      children,
    );
  },
  TabsList: ({ children }: P) =>
    React.createElement("div", { role: "tablist" }, children),
  TabsTrigger: ({ children, value, className }: P) =>
    React.createElement(
      "button",
      {
        role: "tab",
        "data-value": value as string,
        className: className as string,
        onClick: () => tabsOnValueChange?.(value as string),
      },
      children,
    ),
  TabsContent: ({ children, value }: P) =>
    React.createElement(
      "div",
      { role: "tabpanel", "data-tab": value as string },
      children,
    ),
}));

jest.mock("@/components/ui/dialog", () => ({
  Dialog: ({ children, open }: P) =>
    (open as boolean)
      ? React.createElement("div", { "data-testid": "dialog" }, children)
      : null,
  DialogContent: ({ children }: P) =>
    React.createElement("div", null, children),
  DialogHeader: ({ children }: P) => React.createElement("div", null, children),
  DialogTitle: ({ children }: P) => React.createElement("h2", null, children),
  DialogDescription: ({ children }: P) =>
    React.createElement("p", null, children),
  DialogFooter: ({ children }: P) => React.createElement("div", null, children),
}));

jest.mock("@/components/ui/textarea", () => ({
  Textarea: (props: Record<string, unknown>) =>
    React.createElement(
      "textarea",
      props as React.TextareaHTMLAttributes<HTMLTextAreaElement>,
    ),
}));

jest.mock("@/components/ui/input", () => ({
  Input: (props: Record<string, unknown>) =>
    React.createElement(
      "input",
      props as React.InputHTMLAttributes<HTMLInputElement>,
    ),
}));

jest.mock("@/components/ModelOverrideSelect", () => ({
  ModelOverrideSelect: (props: {
    value?: string;
    onChange: (v: string) => void;
  }) =>
    React.createElement("input", {
      "data-testid": "model-override",
      value: props.value || "",
      onChange: (e: React.ChangeEvent<HTMLInputElement>) =>
        props.onChange(e.target.value),
    }),
}));

jest.mock("@/contexts/OrganizationContext", () => ({
  useOrganization: () => ({
    selectedOrganization: "org-1",
    canApproveExecutions: false,
    loading: false,
  }),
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
    listApps: jest.fn(),
  },
}));

jest.mock("@/services/workflowApiService", () => ({
  workflowApiService: {
    getWorkflow: jest.fn(),
    listWorkflows: jest.fn(),
  },
}));

jest.mock("@/services/agentConfigService", () => ({
  agentConfigService: {
    listAgentConfigs: jest.fn().mockResolvedValue([]),
  },
}));

import { AppDetailView } from "../AppDetailView";

const CONFLICT = new Error(
  "app_manifest_conflict: app app-123 was modified concurrently (7 attempts). Please retry.",
);

const mockApp = {
  appId: "app-123",
  orgId: "org-1",
  name: "Test App",
  description: "A test application",
  status: "DRAFT" as const,
  workflowIds: [],
  agentBindings: [
    {
      agentId: "agent-1",
      name: "Agent One",
      status: "READY" as const,
      addedAt: "2024-01-01T00:00:00Z",
    },
  ],
  permissions: [],
  configSchema: null,
  configValues: null,
  createdBy: "user-1",
  createdByName: "Jane Doe",
  createdAt: "2024-01-01T00:00:00Z",
  updatedAt: "2024-01-15T00:00:00Z",
  version: 1,
};

const defaultProps = {
  appId: "app-123",
  onBack: jest.fn(),
  onNavigate: jest.fn(),
};

type ToastOptions = {
  description?: string;
  action?: { label: string; onClick: () => void };
};

/** The options of the most recent Retry-prompt toast. */
function retryToastOptions(): ToastOptions {
  const calls = (toast.error as jest.Mock).mock.calls;
  const call = calls.find(
    ([, opts]) => (opts as ToastOptions | undefined)?.action,
  );
  expect(call).toBeDefined();
  return call![1] as ToastOptions;
}

async function renderView() {
  render(<AppDetailView {...defaultProps} />);
  await waitFor(() => expect(screen.getByText("Test App")).toBeInTheDocument());
}

async function openBindDialog() {
  await renderView();
  fireEvent.click(screen.getByText("Workflows"));
  await waitFor(() => fireEvent.click(screen.getAllByText("Bind Workflow")[0]));
  await waitFor(() =>
    expect(screen.getByText("Bind Workflow to App")).toBeInTheDocument(),
  );
}

describe("AppDetailView: app manifest write conflict", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    tabsOnValueChange = null;
    (appApiService.getApp as jest.Mock).mockResolvedValue(mockApp);
    (appApiService.listApps as jest.Mock).mockResolvedValue({ items: [] });
    (workflowApiService.getWorkflow as jest.Mock).mockResolvedValue({});
    (workflowApiService.listWorkflows as jest.Mock).mockResolvedValue({
      items: [
        {
          workflowId: "wf-free",
          name: "Free Workflow",
          status: "DRAFT",
          appId: null,
        },
      ],
    });
  });

  describe("binding a workflow", () => {
    it("offers a Retry action instead of replacing the page with a failure", async () => {
      (appApiService.bindWorkflowToApp as jest.Mock).mockRejectedValueOnce(
        CONFLICT,
      );
      await openBindDialog();

      fireEvent.click(await screen.findByText("Bind"));

      await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
      const opts = retryToastOptions();
      expect(opts.action?.label).toBe("Retry");
      expect(opts.description).toMatch(/retry/i);
      // The raw backend message is not shown, and the app page is still there.
      expect(
        screen.queryByText(/app_manifest_conflict/),
      ).not.toBeInTheDocument();
      expect(screen.getByText("Test App")).toBeInTheDocument();
      // The picker stays open so the user does not have to find the workflow again.
      expect(screen.getByText("Bind Workflow to App")).toBeInTheDocument();
    });

    it("re-runs the same write when Retry is chosen, and finishes the flow on success", async () => {
      (appApiService.bindWorkflowToApp as jest.Mock)
        .mockRejectedValueOnce(CONFLICT)
        .mockResolvedValueOnce({});
      await openBindDialog();
      fireEvent.click(await screen.findByText("Bind"));
      await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
      const loadsBefore = (appApiService.getApp as jest.Mock).mock.calls.length;

      await act(async () => {
        retryToastOptions().action!.onClick();
      });

      expect(appApiService.bindWorkflowToApp).toHaveBeenCalledTimes(2);
      expect(appApiService.bindWorkflowToApp).toHaveBeenLastCalledWith(
        "app-123",
        "wf-free",
      );
      await waitFor(() =>
        expect(
          (appApiService.getApp as jest.Mock).mock.calls.length,
        ).toBeGreaterThan(loadsBefore),
      );
      await waitFor(() =>
        expect(
          screen.queryByText("Bind Workflow to App"),
        ).not.toBeInTheDocument(),
      );
    });

    it("offers Retry again when the retried write conflicts again", async () => {
      (appApiService.bindWorkflowToApp as jest.Mock).mockRejectedValue(
        CONFLICT,
      );
      await openBindDialog();
      fireEvent.click(await screen.findByText("Bind"));
      await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));

      await act(async () => {
        retryToastOptions().action!.onClick();
      });

      await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(2));
      expect((toast.error as jest.Mock).mock.calls[1][1].action.label).toBe(
        "Retry",
      );
    });

    it("keeps the generic failure screen for other errors", async () => {
      (appApiService.bindWorkflowToApp as jest.Mock).mockRejectedValueOnce(
        new Error("Access denied: requires editor role for app app-123"),
      );
      await openBindDialog();

      fireEvent.click(await screen.findByText("Bind"));

      await waitFor(() =>
        expect(
          screen.getByText(/Access denied: requires editor role/),
        ).toBeInTheDocument(),
      );
      expect(toast.error).not.toHaveBeenCalled();
    });
  });

  describe("removing an agent", () => {
    it("offers Retry on a conflict and re-runs the removal", async () => {
      (appApiService.removeAppComponent as jest.Mock)
        .mockRejectedValueOnce(CONFLICT)
        .mockResolvedValueOnce({});
      await renderView();

      fireEvent.click(await screen.findByText("Remove"));
      await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
      expect(screen.getByText("Test App")).toBeInTheDocument();

      await act(async () => {
        retryToastOptions().action!.onClick();
      });

      expect(appApiService.removeAppComponent).toHaveBeenCalledTimes(2);
      expect(appApiService.removeAppComponent).toHaveBeenLastCalledWith(
        "app-123",
        "agent",
        "agent-1",
      );
    });
  });

  describe("saving the admin email on the Configuration tab", () => {
    it("offers Retry on a conflict (it was previously logged and dropped) and re-saves with the same value", async () => {
      (appApiService.setAppConfigValues as jest.Mock)
        .mockRejectedValueOnce(CONFLICT)
        .mockResolvedValueOnce({});
      await renderView();
      fireEvent.click(screen.getByText("Configuration"));
      const input = await screen.findByPlaceholderText("admin@example.com");
      fireEvent.change(input, { target: { value: "ops@example.com" } });

      fireEvent.click(screen.getByText("Save"));
      await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));

      await act(async () => {
        retryToastOptions().action!.onClick();
      });

      expect(appApiService.setAppConfigValues).toHaveBeenCalledTimes(2);
      expect(appApiService.setAppConfigValues).toHaveBeenLastCalledWith(
        "app-123",
        JSON.stringify({ adminEmail: "ops@example.com" }),
        1,
      );
    });
  });
});
