/**
 * useDashboardData: the state of each list (CIT-849).
 *
 * The System Health card must not show the last good value of a list whose
 * latest call failed, so the hook reports per list whether the latest call
 * succeeded.
 */
import { renderHook, waitFor, act } from "@testing-library/react";

jest.mock("../../services/projectService", () => ({
  projectService: { listProjects: jest.fn() },
}));
jest.mock("../../services/agentConfigService", () => ({
  agentConfigService: { listAgentConfigs: jest.fn() },
}));
jest.mock("../../services/workflowApiService", () => ({
  workflowApiService: { listWorkflows: jest.fn() },
}));
jest.mock("../../services/integrationServiceBackend", () => ({
  integrationServiceBackend: { listIntegrations: jest.fn() },
}));
jest.mock("../../services/datastoreService", () => ({
  datastoreService: { listDataStores: jest.fn() },
}));

import { projectService } from "../../services/projectService";
import { agentConfigService } from "../../services/agentConfigService";
import { workflowApiService } from "../../services/workflowApiService";
import { integrationServiceBackend } from "../../services/integrationServiceBackend";
import { datastoreService } from "../../services/datastoreService";
import { useDashboardData } from "../useDashboardData";

const listProjects = projectService.listProjects as jest.Mock;
const listAgentConfigs = agentConfigService.listAgentConfigs as jest.Mock;
const listWorkflows = workflowApiService.listWorkflows as jest.Mock;
const listIntegrations =
  integrationServiceBackend.listIntegrations as jest.Mock;
const listDataStores = datastoreService.listDataStores as jest.Mock;

describe("useDashboardData sources", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    listProjects.mockResolvedValue([]);
    listAgentConfigs.mockResolvedValue([{ agentId: "a1", state: "active" }]);
    listWorkflows.mockResolvedValue({
      items: [{ workflowId: "w1", status: "PUBLISHED" }],
    });
    listIntegrations.mockResolvedValue([
      { integrationId: "i1", status: "CONNECTED" },
    ]);
    listDataStores.mockResolvedValue([
      { dataStoreId: "d1", status: "CONNECTED" },
    ]);
  });

  test("every list is loading before the first answer", () => {
    listAgentConfigs.mockReturnValue(new Promise(() => undefined));
    const { result } = renderHook(() => useDashboardData());
    expect(result.current.sources).toEqual({
      agents: "loading",
      workflows: "loading",
      integrations: "loading",
      dataStores: "loading",
    });
  });

  test("every list is ok when every call succeeds", async () => {
    const { result } = renderHook(() => useDashboardData());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.sources).toEqual({
      agents: "ok",
      workflows: "ok",
      integrations: "ok",
      dataStores: "ok",
    });
  });

  test("only the list whose call failed is an error", async () => {
    listDataStores.mockRejectedValue(new Error("boom"));
    const { result } = renderHook(() => useDashboardData());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.sources).toEqual({
      agents: "ok",
      workflows: "ok",
      integrations: "ok",
      dataStores: "error",
    });
  });

  test("a list that fails after it was ok turns to error on the next load", async () => {
    const { result } = renderHook(() => useDashboardData());
    await waitFor(() => expect(result.current.sources.agents).toBe("ok"));
    listAgentConfigs.mockRejectedValue(new Error("boom"));
    await act(async () => {
      result.current.refresh();
    });
    await waitFor(() => expect(result.current.sources.agents).toBe("error"));
  });

  test("a list that recovers turns back to ok", async () => {
    listAgentConfigs.mockRejectedValueOnce(new Error("boom"));
    const { result } = renderHook(() => useDashboardData());
    await waitFor(() => expect(result.current.sources.agents).toBe("error"));
    await act(async () => {
      result.current.refresh();
    });
    await waitFor(() => expect(result.current.sources.agents).toBe("ok"));
  });
});
