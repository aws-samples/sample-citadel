/**
 * AppDetailView: every bound agent is listed on the Agents tab.
 * Resolved agents show their name and a copyable agent id. Agents the server
 * could not resolve are looked up by id: "Missing agent <id>" (warning style,
 * Unbind) when the lookup answers not-found, "Could not load agent <id>" with
 * Retry when it fails. BoundAgentCard.test.tsx covers each card state.
 */
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import { appApiService } from "../../services/appApiService";
import { workflowApiService } from "../../services/workflowApiService";
import { agentConfigService } from "../../services/agentConfigService";

jest.mock("sonner", () => ({
  toast: { error: jest.fn(), success: jest.fn() },
}));

jest.mock("@/components/ModelOverrideSelect", () => ({
  ModelOverrideSelect: () => null,
}));

jest.mock("@/contexts/OrganizationContext", () => ({
  useOrganization: () => ({ selectedOrganization: "org-1" }),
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
    getAgentConfig: jest.fn().mockResolvedValue(null),
  },
}));

import { AppDetailView } from "../AppDetailView";

const baseApp = {
  appId: "app-123",
  orgId: "org-1",
  name: "Test App",
  description: "A test application",
  status: "DRAFT" as const,
  workflowIds: [],
  agentBindings: [
    {
      agentId: "agent-resolved-1",
      name: "Resolved One",
      status: "READY" as const,
      addedAt: "2024-01-01T00:00:00Z",
    },
    {
      agentId: "agent-gone-2",
      status: "DESIGN" as const,
      addedAt: "2024-01-02T00:00:00Z",
    },
    {
      agentId: "agent-gone-3",
      name: "",
      status: "DESIGN" as const,
      addedAt: "2024-01-03T00:00:00Z",
    },
  ],
  permissions: [],
  createdBy: "user-1",
  createdAt: "2024-01-01T00:00:00Z",
  updatedAt: "2024-01-15T00:00:00Z",
  version: 1,
};

const props = { appId: "app-123", onBack: jest.fn(), onNavigate: jest.fn() };

describe("AppDetailView bound agents", () => {
  let writeText: jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
    writeText = jest.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    (agentConfigService.getAgentConfig as jest.Mock).mockResolvedValue(null);
    (appApiService.getApp as jest.Mock).mockResolvedValue(baseApp);
    (appApiService.listApps as jest.Mock).mockResolvedValue({ items: [] });
    (appApiService.removeAppComponent as jest.Mock).mockResolvedValue({});
    (workflowApiService.listWorkflows as jest.Mock).mockResolvedValue({
      items: [],
    });
  });

  it("lists every binding, resolved and missing", async () => {
    render(<AppDetailView {...props} />);

    await waitFor(() => {
      expect(screen.getByText("Resolved One")).toBeInTheDocument();
    });
    expect(
      await screen.findByText("Missing agent agent-gone-2"),
    ).toBeInTheDocument();
    expect(
      await screen.findByText("Missing agent agent-gone-3"),
    ).toBeInTheDocument();
  });

  it("shows the agent id next to the name of a resolved agent", async () => {
    render(<AppDetailView {...props} />);

    const card = await screen.findByTestId("bound-agent-agent-resolved-1");
    expect(card).toHaveTextContent("Resolved One");
    expect(card).toHaveTextContent("agent-resolved-1");
    expect(card).not.toHaveTextContent("Missing agent");
    expect(card).not.toHaveAttribute("data-missing");
  });

  it("copies the agent id of a resolved agent to the clipboard", async () => {
    render(<AppDetailView {...props} />);

    const copy = await screen.findByTestId("copy-agent-id-agent-resolved-1");
    fireEvent.click(copy);

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith("agent-resolved-1");
    });
  });

  it("copies the agent id of a missing agent to the clipboard", async () => {
    render(<AppDetailView {...props} />);

    const copy = await screen.findByTestId("copy-agent-id-agent-gone-2");
    fireEvent.click(copy);

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith("agent-gone-2");
    });
  });

  it("marks a missing agent with a warning style and no Edit action", async () => {
    render(<AppDetailView {...props} />);

    const card = await screen.findByTestId("bound-agent-agent-gone-2");
    await screen.findByText("Missing agent agent-gone-2");
    expect(card).toHaveAttribute("data-missing", "true");
    expect(card.className).toMatch(/border-chart-4/);
    expect(card).not.toHaveTextContent("Edit");
  });

  it("offers an Unbind action only on missing agents", async () => {
    render(<AppDetailView {...props} />);

    await screen.findByText("Missing agent agent-gone-2");
    const missing = screen.getByTestId("unbind-agent-agent-gone-2");
    expect(missing).toHaveTextContent("Unbind");
    expect(
      screen.getByTestId("unbind-agent-agent-resolved-1"),
    ).toHaveTextContent("Remove");
  });

  it("unbinds a missing agent by its id", async () => {
    render(<AppDetailView {...props} />);

    fireEvent.click(await screen.findByTestId("unbind-agent-agent-gone-3"));

    await waitFor(() => {
      expect(appApiService.removeAppComponent).toHaveBeenCalledWith(
        "app-123",
        "agent",
        "agent-gone-3",
      );
    });
  });

  it("reloads the app after unbinding a missing agent", async () => {
    render(<AppDetailView {...props} />);
    await screen.findByTestId("unbind-agent-agent-gone-2");
    const callsBefore = (appApiService.getApp as jest.Mock).mock.calls.length;

    fireEvent.click(screen.getByTestId("unbind-agent-agent-gone-2"));

    await waitFor(() => {
      expect(
        (appApiService.getApp as jest.Mock).mock.calls.length,
      ).toBeGreaterThan(callsBefore);
    });
  });

  it("shows Could not load agent with Retry, not Missing agent, when the lookup fails", async () => {
    (agentConfigService.getAgentConfig as jest.Mock).mockRejectedValue(
      new Error("network"),
    );
    jest.spyOn(console, "error").mockImplementation(() => {});
    render(<AppDetailView {...props} />);

    expect(
      await screen.findByText("Could not load agent agent-gone-2"),
    ).toBeInTheDocument();
    expect(screen.queryByText("Missing agent agent-gone-2")).toBeNull();
    expect(screen.getByTestId("retry-agent-agent-gone-2")).toBeInTheDocument();
  });
});
