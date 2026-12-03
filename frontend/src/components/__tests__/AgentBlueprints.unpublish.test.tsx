/**
 * AgentBlueprints: Unpublish action.
 *
 * Unpublish sits beside Publish and moves a PUBLISHED workflow back to DRAFT
 * (the server refuses it while a PUBLISHED app is bound). On an
 * organisation-level workflow it needs registry update permission (architect
 * or admin), so for other roles it stays visible but disabled with an
 * explanatory tooltip, the same way Run and Cancel are. App-level workflows
 * are not affected by the role gate.
 */
import React from "react";
import { render, screen, fireEvent, act } from "@testing-library/react";
import "@testing-library/jest-dom";

jest.mock("uuid", () => ({ v4: () => "test-uuid" }));
jest.mock("react-router-dom", () => ({
  ...jest.requireActual("react-router-dom"),
  useNavigate: () => jest.fn(),
  useParams: () => ({}),
}));
jest.mock("@xyflow/react", () => ({
  __esModule: true,
  ReactFlowProvider: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
}));
jest.mock("../WorkflowCanvas", () => ({
  WorkflowCanvas: () => <div data-testid="canvas" />,
}));
jest.mock("../AgentTray", () => ({
  AgentTray: () => <div data-testid="agent-tray" />,
}));
jest.mock("../WorkflowToolbar", () => ({
  WorkflowToolbar: () => <div data-testid="toolbar" />,
}));
jest.mock("../NodeConfigurationPanel", () => ({
  NodeConfigurationPanel: () => null,
}));
jest.mock("../RunWorkflowDialog", () => ({
  RunWorkflowDialog: () => null,
}));
jest.mock("../ui/tooltip", () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  TooltipTrigger: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  TooltipContent: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="tooltip-content">{children}</div>
  ),
  TooltipProvider: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
}));
jest.mock("sonner", () => ({
  toast: { success: jest.fn(), error: jest.fn(), warning: jest.fn() },
}));

const mockUseOrganization = jest.fn();
jest.mock("../../contexts/OrganizationContext", () => ({
  useOrganization: () => mockUseOrganization(),
}));

jest.mock("../../services/workflowApiService", () => ({
  workflowApiService: {
    createWorkflow: jest.fn(),
    updateWorkflow: jest.fn(),
    getWorkflow: jest.fn(),
    publishWorkflow: jest.fn(),
    unpublishWorkflow: jest.fn(),
  },
}));
jest.mock("../../services/executionApiService", () => ({
  executionApiService: {
    startExecution: jest.fn(),
    cancelExecution: jest.fn(),
  },
}));
jest.mock("../../services/agentConfigService", () => ({
  agentConfigService: { listAgentConfigs: jest.fn() },
}));
jest.mock("../../services/server", () => ({
  __esModule: true,
  default: { subscribe: jest.fn() },
}));

import { toast } from "sonner";
import { AgentBlueprints } from "../AgentBlueprints";
import { workflowApiService } from "../../services/workflowApiService";
import { agentConfigService } from "../../services/agentConfigService";
import serverService from "../../services/server";

const UNPUBLISH_MESSAGE =
  "Organisation-level workflows can be unpublished by architects and admins";

const flush = async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
};

function userWithRole(role?: string) {
  mockUseOrganization.mockReturnValue({
    selectedOrganization: "org-1",
    currentUser: { organization: "org-1", userId: "user-1", role },
    canApproveExecutions: role === "admin" || role === "architect",
  });
}

const definition = JSON.stringify({
  version: "1.0.0",
  id: "def-1",
  name: "Flow",
  createdAt: "2024-01-01T00:00:00Z",
  updatedAt: "2024-01-01T00:00:00Z",
  nodes: [
    {
      id: "node-a",
      agentId: "agent-known",
      position: { x: 0, y: 0 },
      configuration: {},
    },
  ],
  edges: [],
});

function workflow(status: "PUBLISHED" | "DRAFT", appId: string | null) {
  return {
    workflowId: "wf-42",
    orgId: "org-1",
    appId,
    name: "Flow",
    status,
    version: 3,
    definition,
  };
}

async function open(status: "PUBLISHED" | "DRAFT", appId: string | null) {
  (workflowApiService.getWorkflow as jest.Mock).mockResolvedValue(
    workflow(status, appId),
  );
  render(<AgentBlueprints workflowId="wf-42" />);
  await flush();
}

const unpublishButton = () =>
  screen.getByRole("button", { name: /^unpublish/i });

describe("AgentBlueprints Unpublish action", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    localStorage.clear();
    (agentConfigService.listAgentConfigs as jest.Mock).mockResolvedValue([
      { agentId: "agent-known", name: "Known", description: "", tools: [] },
    ]);
    (workflowApiService.unpublishWorkflow as jest.Mock).mockResolvedValue({
      workflowId: "wf-42",
      status: "DRAFT",
      version: 4,
    });
    (serverService.subscribe as jest.Mock).mockReturnValue(jest.fn());
    userWithRole("architect");
  });

  describe("visibility", () => {
    it("shows Unpublish beside Publish on a PUBLISHED workflow", async () => {
      await open("PUBLISHED", "app-1");
      expect(unpublishButton()).toBeEnabled();
      expect(
        screen.getByRole("button", { name: /^published$/i }),
      ).toBeDisabled();
    });

    it("does not show Unpublish on a DRAFT workflow", async () => {
      await open("DRAFT", "app-1");
      expect(
        screen.queryByRole("button", { name: /^unpublish/i }),
      ).not.toBeInTheDocument();
    });

    it("does not show Unpublish before any workflow exists", async () => {
      render(<AgentBlueprints />);
      await flush();
      expect(
        screen.queryByRole("button", { name: /^unpublish/i }),
      ).not.toBeInTheDocument();
    });
  });

  describe("clicking Unpublish", () => {
    it("calls the mutation with the workflow id", async () => {
      await open("PUBLISHED", "app-1");
      fireEvent.click(unpublishButton());
      await flush();
      expect(workflowApiService.unpublishWorkflow).toHaveBeenCalledWith(
        "wf-42",
      );
    });

    it("moves the canvas to DRAFT: Publish is enabled, Run is disabled, Unpublish is gone", async () => {
      await open("PUBLISHED", "app-1");
      expect(
        screen.getByRole("button", { name: /run workflow/i }),
      ).toBeEnabled();

      fireEvent.click(unpublishButton());
      await flush();

      expect(screen.getByRole("button", { name: /^publish$/i })).toBeEnabled();
      expect(
        screen.getByRole("button", { name: /run workflow/i }),
      ).toBeDisabled();
      expect(
        screen.queryByRole("button", { name: /^unpublish/i }),
      ).not.toBeInTheDocument();
      expect(toast.success).toHaveBeenCalledWith("Workflow unpublished");
    });

    it("keeps the canvas PUBLISHED and shows the server refusal when the mutation fails", async () => {
      (workflowApiService.unpublishWorkflow as jest.Mock).mockRejectedValue(
        new Error(
          "Cannot unpublish workflow wf-42: it is bound to app app-1, which is PUBLISHED.",
        ),
      );
      await open("PUBLISHED", "app-1");

      fireEvent.click(unpublishButton());
      await flush();

      expect(screen.getByRole("alert")).toHaveTextContent(
        /bound to app app-1, which is PUBLISHED/,
      );
      expect(toast.error).toHaveBeenCalledWith(
        "Failed to unpublish workflow",
        expect.objectContaining({
          description: expect.stringContaining("bound to app app-1"),
        }),
      );
      expect(
        screen.getByRole("button", { name: /^published$/i }),
      ).toBeInTheDocument();
      expect(unpublishButton()).toBeEnabled();
    });

    it("disables the button while the request is in flight", async () => {
      let resolve: (v: unknown) => void = () => undefined;
      (workflowApiService.unpublishWorkflow as jest.Mock).mockReturnValue(
        new Promise((r) => {
          resolve = r;
        }),
      );
      await open("PUBLISHED", "app-1");

      fireEvent.click(unpublishButton());
      await flush();
      expect(unpublishButton()).toBeDisabled();

      await act(async () => {
        resolve({ workflowId: "wf-42", status: "DRAFT", version: 4 });
      });
    });
  });

  describe("organisation-level workflow, role without registry update", () => {
    it.each(["developer", "project_manager", undefined])(
      "disables Unpublish with the tooltip for role %p",
      async (role) => {
        userWithRole(role);
        await open("PUBLISHED", null);
        expect(unpublishButton()).toBeDisabled();
        expect(screen.getByText(UNPUBLISH_MESSAGE)).toBeInTheDocument();
      },
    );

    it("does not call the mutation when the disabled button is clicked", async () => {
      userWithRole("developer");
      await open("PUBLISHED", null);
      fireEvent.click(unpublishButton());
      await flush();
      expect(workflowApiService.unpublishWorkflow).not.toHaveBeenCalled();
    });
  });

  describe("organisation-level workflow, qualifying role", () => {
    it.each(["architect", "admin"])(
      "enables Unpublish for %s",
      async (role) => {
        userWithRole(role);
        await open("PUBLISHED", null);
        expect(unpublishButton()).toBeEnabled();
        expect(screen.queryByText(UNPUBLISH_MESSAGE)).not.toBeInTheDocument();
      },
    );
  });

  describe("app-level workflow", () => {
    it.each(["developer", undefined])(
      "keeps Unpublish enabled for role %p (the server enforces the app role)",
      async (role) => {
        userWithRole(role);
        await open("PUBLISHED", "app-1");
        expect(unpublishButton()).toBeEnabled();
        expect(screen.queryByText(UNPUBLISH_MESSAGE)).not.toBeInTheDocument();
      },
    );
  });
});
