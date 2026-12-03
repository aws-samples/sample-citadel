/**
 * BoundAgentCard: a binding without a server-resolved name is looked up by id,
 * and the card says what the lookup found instead of calling every unresolved
 * binding "Missing agent":
 *
 *   - lookup returns the agent    -> its name, a normal card
 *   - lookup returns not-found    -> "Missing agent <id>" with Unbind
 *   - lookup fails                -> "Could not load agent <id>" with Retry
 *
 * getAgentConfig answers null both for a deleted agent and for an agent in
 * another organisation (the resolver hides cross-organisation existence on
 * purpose), so the card has no separate "other organisation" state.
 */
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import { agentConfigService } from "../../services/agentConfigService";
import { BoundAgentCard, type BoundAgentBinding } from "../BoundAgentCard";

jest.mock("@/services/agentConfigService", () => ({
  agentConfigService: { getAgentConfig: jest.fn() },
}));

const getAgentConfig = agentConfigService.getAgentConfig as jest.Mock;

const resolved: BoundAgentBinding = {
  agentId: "agent-ok",
  name: "Resolved One",
  status: "READY",
  addedAt: "2024-01-01T00:00:00Z",
};

const unresolved: BoundAgentBinding = {
  agentId: "agent-x",
  status: "DESIGN",
  addedAt: "2024-01-02T00:00:00Z",
};

function renderCard(binding: BoundAgentBinding) {
  const onEdit = jest.fn();
  const onUnbind = jest.fn();
  render(
    <BoundAgentCard
      binding={binding}
      statusClassName="bg-muted text-muted-foreground"
      onEdit={onEdit}
      onUnbind={onUnbind}
    />,
  );
  return {
    onEdit,
    onUnbind,
    card: () => screen.getByTestId(`bound-agent-${binding.agentId}`),
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, "error").mockImplementation(() => {});
});

describe("BoundAgentCard: resolved binding", () => {
  it("shows the server-resolved name and does not look the agent up", () => {
    const { card } = renderCard(resolved);

    expect(card()).toHaveTextContent("Resolved One");
    expect(card()).not.toHaveAttribute("data-state");
    expect(getAgentConfig).not.toHaveBeenCalled();
  });
});

describe("BoundAgentCard: unresolved binding", () => {
  it("looks the agent up by id and shows a neutral label while it loads", async () => {
    let finish: (v: null) => void = () => {};
    getAgentConfig.mockReturnValue(new Promise((r) => (finish = r)));
    const { card } = renderCard(unresolved);

    expect(getAgentConfig).toHaveBeenCalledWith("agent-x");
    expect(card()).toHaveAttribute("data-state", "loading");
    expect(card()).toHaveTextContent("Checking agent agent-x");
    expect(card()).not.toHaveTextContent("Missing agent");
    expect(card()).not.toHaveTextContent("Could not load agent");

    finish(null);
    await waitFor(() =>
      expect(card()).toHaveAttribute("data-state", "missing"),
    );
  });

  describe("lookup returns not-found", () => {
    beforeEach(() => getAgentConfig.mockResolvedValue(null));

    it("labels the binding Missing agent with its id and a warning style", async () => {
      const { card } = renderCard(unresolved);

      expect(
        await screen.findByText("Missing agent agent-x"),
      ).toBeInTheDocument();
      expect(card()).toHaveAttribute("data-state", "missing");
      expect(card()).toHaveAttribute("data-missing", "true");
      expect(card().className).toMatch(/border-chart-4/);
    });

    it("offers Unbind and no Edit or Retry", async () => {
      const { card, onUnbind } = renderCard(unresolved);
      await screen.findByText("Missing agent agent-x");

      expect(card()).not.toHaveTextContent("Edit");
      expect(
        screen.queryByTestId("retry-agent-agent-x"),
      ).not.toBeInTheDocument();
      const unbind = screen.getByTestId("unbind-agent-agent-x");
      expect(unbind).toHaveTextContent("Unbind");
      fireEvent.click(unbind);
      expect(onUnbind).toHaveBeenCalledWith("agent-x");
    });

    it("says the agent was not found rather than that it was deleted", async () => {
      const { card } = renderCard(unresolved);
      await screen.findByText("Missing agent agent-x");

      expect(card()).toHaveTextContent(/not found/i);
      expect(card()).not.toHaveTextContent(/no longer exists/i);
    });
  });

  describe("lookup fails", () => {
    beforeEach(() => getAgentConfig.mockRejectedValue(new Error("network")));

    it("labels the binding Could not load agent, not Missing agent", async () => {
      const { card } = renderCard(unresolved);

      expect(
        await screen.findByText("Could not load agent agent-x"),
      ).toBeInTheDocument();
      expect(card()).toHaveAttribute("data-state", "error");
      expect(card()).not.toHaveTextContent("Missing agent");
      expect(card()).not.toHaveAttribute("data-missing");
    });

    it("offers Retry, and Remove rather than Unbind", async () => {
      renderCard(unresolved);
      await screen.findByText("Could not load agent agent-x");

      expect(screen.getByTestId("retry-agent-agent-x")).toHaveTextContent(
        "Retry",
      );
      expect(screen.getByTestId("unbind-agent-agent-x")).toHaveTextContent(
        "Remove",
      );
    });

    it("Retry looks the agent up again and shows the agent when it now resolves", async () => {
      const { card } = renderCard(unresolved);
      await screen.findByText("Could not load agent agent-x");
      getAgentConfig.mockResolvedValueOnce({
        agentId: "agent-x",
        name: "Back Again",
        config: {},
        state: "active",
      });

      fireEvent.click(screen.getByTestId("retry-agent-agent-x"));

      expect(await screen.findByText("Back Again")).toBeInTheDocument();
      expect(getAgentConfig).toHaveBeenCalledTimes(2);
      expect(card()).toHaveAttribute("data-state", "found");
    });

    it("Retry shows Missing agent when the retry returns not-found", async () => {
      renderCard(unresolved);
      await screen.findByText("Could not load agent agent-x");
      getAgentConfig.mockResolvedValueOnce(null);

      fireEvent.click(screen.getByTestId("retry-agent-agent-x"));

      expect(
        await screen.findByText("Missing agent agent-x"),
      ).toBeInTheDocument();
    });

    it("Retry shows the error again when the retry fails", async () => {
      renderCard(unresolved);
      await screen.findByText("Could not load agent agent-x");

      fireEvent.click(screen.getByTestId("retry-agent-agent-x"));

      await waitFor(() => expect(getAgentConfig).toHaveBeenCalledTimes(2));
      expect(
        await screen.findByText("Could not load agent agent-x"),
      ).toBeInTheDocument();
    });
  });

  describe("lookup returns the agent", () => {
    it("shows its name with Edit available, as for a resolved binding", async () => {
      getAgentConfig.mockResolvedValue({
        agentId: "agent-x",
        name: "Found Late",
        config: {},
        state: "active",
      });
      const { card, onEdit } = renderCard(unresolved);

      expect(await screen.findByText("Found Late")).toBeInTheDocument();
      expect(card()).not.toHaveTextContent("Missing agent");
      fireEvent.click(screen.getByText("Edit"));
      expect(onEdit).toHaveBeenCalledWith(unresolved);
    });

    it("falls back to config.name for a legacy row without a top-level name", async () => {
      getAgentConfig.mockResolvedValue({
        agentId: "agent-x",
        config: { name: "Legacy Name" },
        state: "active",
      });
      renderCard(unresolved);

      expect(await screen.findByText("Legacy Name")).toBeInTheDocument();
    });
  });

  it("treats a lookup that throws synchronously as a failed lookup", async () => {
    getAgentConfig.mockImplementation(() => {
      throw new Error("boom");
    });
    renderCard(unresolved);

    expect(
      await screen.findByText("Could not load agent agent-x"),
    ).toBeInTheDocument();
  });

  it("ignores a lookup that finishes after the card unmounts", async () => {
    let finish: (v: null) => void = () => {};
    getAgentConfig.mockReturnValue(new Promise((r) => (finish = r)));
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    const { unmount } = render(
      <BoundAgentCard
        binding={unresolved}
        statusClassName=""
        onEdit={jest.fn()}
        onUnbind={jest.fn()}
      />,
    );

    unmount();
    finish(null);
    await Promise.resolve();

    expect(errorSpy).not.toHaveBeenCalled();
  });
});
