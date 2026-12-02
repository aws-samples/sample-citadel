/**
 * ExecutionOverlay: organisation-level role gate.
 * When orgLevelActionsDisabled is set, Run and Cancel stay visible but are
 * disabled and carry the explanatory tooltip. Default behaviour is unchanged.
 */
import React from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import "@testing-library/jest-dom";

jest.mock("../ui/tooltip", () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) =>
    React.createElement("div", { "data-testid": "tooltip-root" }, children),
  TooltipTrigger: ({ children }: { children: React.ReactNode }) =>
    React.createElement("div", { "data-testid": "tooltip-trigger" }, children),
  TooltipContent: ({ children }: { children: React.ReactNode }) =>
    React.createElement("div", { "data-testid": "tooltip-content" }, children),
  TooltipProvider: ({ children }: { children: React.ReactNode }) =>
    React.createElement("div", null, children),
}));

import { ExecutionOverlay } from "../ExecutionOverlay";

const MESSAGE =
  "Organisation-level workflows can be run by architects and admins";

function renderOverlay(
  props: Partial<React.ComponentProps<typeof ExecutionOverlay>> = {},
) {
  const onRun = jest.fn();
  const onCancel = jest.fn();
  render(
    <ExecutionOverlay
      nodeResults={{}}
      executionStatus="pending"
      workflowStatus="PUBLISHED"
      onRun={onRun}
      onCancel={onCancel}
      executionId="exec-1"
      {...props}
    />,
  );
  return { onRun, onCancel };
}

describe("ExecutionOverlay org-level role gate", () => {
  describe("role lacks registry update permission", () => {
    it("disables Run and shows the tooltip", () => {
      renderOverlay({ orgLevelActionsDisabled: true });
      expect(
        screen.getByRole("button", { name: "Run Workflow" }),
      ).toBeDisabled();
      expect(screen.getByTestId("tooltip-content")).toHaveTextContent(MESSAGE);
    });

    it("keeps Run disabled and does not call onRun on click", async () => {
      const { onRun } = renderOverlay({ orgLevelActionsDisabled: true });
      await userEvent.click(
        screen.getByRole("button", { name: "Run Workflow" }),
      );
      expect(onRun).not.toHaveBeenCalled();
    });

    it("shows Cancel disabled with the tooltip while an execution runs", async () => {
      const { onCancel } = renderOverlay({
        orgLevelActionsDisabled: true,
        executionStatus: "running",
      });
      const cancel = screen.getByRole("button", { name: "Cancel" });
      expect(cancel).toBeDisabled();
      expect(
        screen
          .getAllByTestId("tooltip-content")
          .filter((el) => el.textContent === MESSAGE),
      ).toHaveLength(2);
      await userEvent.click(cancel);
      expect(onCancel).not.toHaveBeenCalled();
    });

    it("still shows the execution status (data is never hidden)", () => {
      renderOverlay({
        orgLevelActionsDisabled: true,
        executionStatus: "running",
      });
      expect(screen.getByText(/Status: running/)).toBeInTheDocument();
    });

    it("uses the role message over the publish hint for a draft workflow", () => {
      renderOverlay({
        orgLevelActionsDisabled: true,
        workflowStatus: "DRAFT",
      });
      expect(screen.getByTestId("tooltip-content")).toHaveTextContent(MESSAGE);
    });
  });

  describe("role holds registry update permission (or app-level)", () => {
    it("enables Run for a published workflow", async () => {
      const { onRun } = renderOverlay({ orgLevelActionsDisabled: false });
      const run = screen.getByRole("button", { name: "Run Workflow" });
      expect(run).toBeEnabled();
      await userEvent.click(run);
      expect(onRun).toHaveBeenCalledTimes(1);
      expect(screen.queryByText(MESSAGE)).not.toBeInTheDocument();
    });

    it("enables Cancel while an execution runs", async () => {
      const { onCancel } = renderOverlay({ executionStatus: "running" });
      const cancel = screen.getByRole("button", { name: "Cancel" });
      expect(cancel).toBeEnabled();
      await userEvent.click(cancel);
      expect(onCancel).toHaveBeenCalledTimes(1);
      expect(screen.queryByText(MESSAGE)).not.toBeInTheDocument();
    });

    it("keeps the publish hint for a draft workflow when the prop is omitted", () => {
      renderOverlay({ workflowStatus: "DRAFT" });
      expect(screen.getByTestId("tooltip-content")).toHaveTextContent(
        "Publish the workflow to run it",
      );
    });
  });
});
