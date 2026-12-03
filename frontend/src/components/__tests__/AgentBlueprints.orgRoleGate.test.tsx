/**
 * AgentBlueprints: organisation-level workflow role gate.
 *
 * Running or cancelling a workflow that has no app needs registry update
 * permission (architect or admin). For other roles Run and Cancel stay
 * visible but disabled with an explanatory tooltip. App-level workflows are
 * not affected.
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
  WorkflowCanvas: ({
    setNodes,
  }: {
    setNodes: (u: () => unknown[]) => void;
  }) => (
    <button
      data-testid="add-node"
      onClick={() =>
        setNodes(() => [
          {
            id: "node-1",
            type: "agentNode",
            position: { x: 0, y: 0 },
            data: {
              agentId: "agent-known",
              label: "A1",
              inputCount: 1,
              outputCount: 1,
              configuration: {},
            },
          },
        ])
      }
    >
      add node
    </button>
  ),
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

import { AgentBlueprints } from "../AgentBlueprints";
import { workflowApiService } from "../../services/workflowApiService";
import { agentConfigService } from "../../services/agentConfigService";
import serverService from "../../services/server";

const MESSAGE =
  "Organisation-level workflows can be run by architects and admins";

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

function publishedWorkflow(appId: string | null) {
  return {
    workflowId: "wf-42",
    orgId: "org-1",
    appId,
    name: "Flow",
    status: "PUBLISHED",
    version: 3,
    definition,
  };
}

async function openPublished(appId: string | null) {
  (workflowApiService.getWorkflow as jest.Mock).mockResolvedValue(
    publishedWorkflow(appId),
  );
  render(<AgentBlueprints workflowId="wf-42" />);
  await flush();
}

describe("AgentBlueprints org-level role gate", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    localStorage.clear();
    (agentConfigService.listAgentConfigs as jest.Mock).mockResolvedValue([
      { agentId: "agent-known", name: "Known", description: "", tools: [] },
    ]);
    (workflowApiService.updateWorkflow as jest.Mock).mockResolvedValue({
      workflowId: "wf-42",
      status: "PUBLISHED",
      version: 4,
    });
    (serverService.subscribe as jest.Mock).mockReturnValue(jest.fn());
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  describe("organisation-level workflow, role without registry update", () => {
    it.each(["developer", "project_manager", undefined])(
      "disables Run with the tooltip for role %p",
      async (role) => {
        userWithRole(role);
        await openPublished(null);
        expect(
          screen.getByRole("button", { name: /run workflow/i }),
        ).toBeDisabled();
        // Unpublish adds a second tooltip, so pick the Run one by its text.
        expect(screen.getByText(MESSAGE)).toBeInTheDocument();
      },
    );

    it("still shows Publish and History (data and navigation stay available)", async () => {
      userWithRole("developer");
      await openPublished(null);
      expect(
        screen.getByRole("button", { name: /published/i }),
      ).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /history/i })).toBeEnabled();
    });

    it("disables Run for a newly created workflow (no app)", async () => {
      userWithRole("developer");
      (workflowApiService.createWorkflow as jest.Mock).mockResolvedValue({
        workflowId: "wf-new",
        status: "PUBLISHED",
        version: 1,
      });
      render(<AgentBlueprints />);
      fireEvent.click(screen.getByTestId("add-node"));
      await act(async () => {
        jest.advanceTimersByTime(2000);
      });
      await flush();
      expect(
        screen.getByRole("button", { name: /run workflow/i }),
      ).toBeDisabled();
    });
  });

  describe("organisation-level workflow, qualifying role", () => {
    it.each(["architect", "admin"])("enables Run for %s", async (role) => {
      userWithRole(role);
      await openPublished(null);
      expect(
        screen.getByRole("button", { name: /run workflow/i }),
      ).toBeEnabled();
      expect(screen.queryByText(MESSAGE)).not.toBeInTheDocument();
    });
  });

  describe("app-level workflow", () => {
    it.each(["developer", undefined])(
      "keeps Run enabled for role %p",
      async (role) => {
        userWithRole(role);
        await openPublished("app-1");
        expect(
          screen.getByRole("button", { name: /run workflow/i }),
        ).toBeEnabled();
        expect(screen.queryByText(MESSAGE)).not.toBeInTheDocument();
      },
    );
  });
});
