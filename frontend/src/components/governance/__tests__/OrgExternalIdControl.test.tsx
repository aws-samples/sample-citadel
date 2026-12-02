/**
 * OrgExternalIdControl — admin-only control that issues an organisation's STS
 * external id, shows it masked, and lets the admin reveal and copy it.
 */
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import type { ButtonHTMLAttributes, HTMLAttributes } from "react";

jest.mock("@/components/ui/button", () => ({
  Button: ({
    children,
    onClick,
    disabled,
    ...rest
  }: ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button onClick={onClick} disabled={disabled} {...rest}>
      {children}
    </button>
  ),
}));
jest.mock("@/components/ui/badge", () => ({
  Badge: ({
    children,
    className,
    ...rest
  }: HTMLAttributes<HTMLSpanElement>) => (
    <span className={className} {...rest}>
      {children}
    </span>
  ),
}));

const mockIssue = jest.fn();
jest.mock("@/services/userManagementService", () => ({
  userManagementService: {
    issueOrganizationExternalId: (...args: unknown[]) => mockIssue(...args),
  },
}));

import { OrgExternalIdControl } from "../OrgExternalIdControl";

const EXTERNAL_ID = "Zk3-example-external-id-0123456789ab";
const baseOrg = { orgId: "org-1", name: "Acme" };

const mockWriteText = jest.fn();

function renderControl(
  overrides: Partial<Parameters<typeof OrgExternalIdControl>[0]> = {},
) {
  return render(
    <OrgExternalIdControl org={baseOrg} isAdmin={true} {...overrides} />,
  );
}

async function issue() {
  fireEvent.click(
    screen.getByRole("button", { name: /issue external id for acme/i }),
  );
  await waitFor(() =>
    expect(screen.getByTestId("org-external-id-value")).toBeInTheDocument(),
  );
}

describe("OrgExternalIdControl", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIssue.mockResolvedValue(EXTERNAL_ID);
    mockWriteText.mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: mockWriteText },
      configurable: true,
    });
  });

  describe("visibility", () => {
    it("renders nothing for a non-admin", () => {
      const { container } = renderControl({ isAdmin: false });

      expect(
        screen.queryByTestId("org-external-id-control"),
      ).not.toBeInTheDocument();
      expect(container).toBeEmptyDOMElement();
    });

    it("does not call the service for a non-admin", () => {
      renderControl({ isAdmin: false });

      expect(mockIssue).not.toHaveBeenCalled();
    });

    it("renders for an admin", () => {
      renderControl();

      expect(screen.getByTestId("org-external-id-control")).toBeInTheDocument();
    });
  });

  describe("before an id is shown", () => {
    it("says no id is loaded and offers an Issue button", () => {
      renderControl();

      expect(screen.getByTestId("org-external-id-status")).toHaveTextContent(
        "Not loaded",
      );
      expect(
        screen.getByRole("button", { name: /issue external id for acme/i }),
      ).toBeEnabled();
      expect(
        screen.queryByTestId("org-external-id-value"),
      ).not.toBeInTheDocument();
    });

    it("does not fetch the id on render", () => {
      renderControl();

      expect(mockIssue).not.toHaveBeenCalled();
    });

    it("tells the admin to add the id as the sts:ExternalId condition of the role trust policy", () => {
      renderControl();

      const note = screen.getByTestId("org-external-id-instruction");
      expect(note).toHaveTextContent("sts:ExternalId");
      expect(note).toHaveTextContent("trust policy");
      expect(note).toHaveTextContent("docs/AGENT_IMPORT.md");
    });

    it("shows no trust policy JSON", () => {
      const { container } = renderControl();

      expect(container.textContent).not.toContain('"Principal"');
      expect(container.querySelector("pre")).toBeNull();
    });
  });

  describe("issue flow", () => {
    it("issues the id for the organisation and marks it as issued", async () => {
      renderControl();

      await issue();

      expect(mockIssue).toHaveBeenCalledTimes(1);
      expect(mockIssue).toHaveBeenCalledWith("org-1");
      expect(screen.getByTestId("org-external-id-status")).toHaveTextContent(
        "Issued",
      );
    });

    it("masks the id until the admin reveals it", async () => {
      renderControl();

      await issue();

      expect(screen.getByTestId("org-external-id-value")).not.toHaveTextContent(
        EXTERNAL_ID,
      );
      expect(document.body.textContent).not.toContain(EXTERNAL_ID);
    });

    it("reveals and hides the id", async () => {
      renderControl();
      await issue();

      fireEvent.click(
        screen.getByRole("button", { name: /reveal external id for acme/i }),
      );
      expect(screen.getByTestId("org-external-id-value")).toHaveTextContent(
        EXTERNAL_ID,
      );

      fireEvent.click(
        screen.getByRole("button", { name: /hide external id for acme/i }),
      );
      expect(screen.getByTestId("org-external-id-value")).not.toHaveTextContent(
        EXTERNAL_ID,
      );
    });

    it("disables the button while issuing", async () => {
      let resolve: (v: string) => void = () => {};
      mockIssue.mockReturnValue(new Promise<string>((r) => (resolve = r)));
      renderControl();

      fireEvent.click(
        screen.getByRole("button", { name: /issue external id for acme/i }),
      );

      expect(
        screen.getByRole("button", {
          name: /issu(e|ing) external id for acme/i,
        }),
      ).toBeDisabled();
      resolve(EXTERNAL_ID);
      await waitFor(() =>
        expect(screen.getByTestId("org-external-id-value")).toBeInTheDocument(),
      );
    });

    it("shows an error and no id when issuing fails", async () => {
      mockIssue.mockRejectedValue(new Error("Not authorized"));
      renderControl();

      fireEvent.click(
        screen.getByRole("button", { name: /issue external id for acme/i }),
      );

      await waitFor(() =>
        expect(screen.getByTestId("org-external-id-error")).toHaveTextContent(
          "Not authorized",
        ),
      );
      expect(
        screen.queryByTestId("org-external-id-value"),
      ).not.toBeInTheDocument();
      expect(screen.getByTestId("org-external-id-status")).toHaveTextContent(
        "Not loaded",
      );
    });

    it("uses a fallback message when the error has no message", async () => {
      mockIssue.mockRejectedValue("boom");
      renderControl();

      fireEvent.click(
        screen.getByRole("button", { name: /issue external id for acme/i }),
      );

      await waitFor(() =>
        expect(screen.getByTestId("org-external-id-error")).toHaveTextContent(
          "Failed to issue external id",
        ),
      );
    });

    it("starts as issued and masked when the organisation already carries an id", () => {
      renderControl({ org: { ...baseOrg, externalId: EXTERNAL_ID } });

      expect(screen.getByTestId("org-external-id-status")).toHaveTextContent(
        "Issued",
      );
      expect(document.body.textContent).not.toContain(EXTERNAL_ID);
      expect(
        screen.queryByRole("button", { name: /issue external id for acme/i }),
      ).not.toBeInTheDocument();
    });
  });

  describe("copy", () => {
    it("copies the full id without revealing it", async () => {
      renderControl();
      await issue();

      fireEvent.click(
        screen.getByRole("button", { name: /copy external id for acme/i }),
      );

      await waitFor(() =>
        expect(mockWriteText).toHaveBeenCalledWith(EXTERNAL_ID),
      );
      expect(screen.getByTestId("org-external-id-value")).not.toHaveTextContent(
        EXTERNAL_ID,
      );
    });

    it("confirms the copy", async () => {
      renderControl();
      await issue();

      fireEvent.click(
        screen.getByRole("button", { name: /copy external id for acme/i }),
      );

      await waitFor(() =>
        expect(
          screen.getByRole("button", { name: /copy external id for acme/i }),
        ).toHaveTextContent("Copied"),
      );
    });

    it("tells the admin when the clipboard is unavailable, without showing the id", async () => {
      mockWriteText.mockRejectedValue(new Error("denied"));
      renderControl();
      await issue();

      fireEvent.click(
        screen.getByRole("button", { name: /copy external id for acme/i }),
      );

      await waitFor(() =>
        expect(screen.getByTestId("org-external-id-error")).toHaveTextContent(
          "Could not copy to the clipboard",
        ),
      );
      expect(document.body.textContent).not.toContain(EXTERNAL_ID);
    });

    it("has no copy button before an id is issued", () => {
      renderControl();

      expect(
        screen.queryByRole("button", { name: /copy external id for acme/i }),
      ).not.toBeInTheDocument();
    });
  });

  describe("logging", () => {
    it("never logs the id", async () => {
      const spies = [
        jest.spyOn(console, "log").mockImplementation(() => {}),
        jest.spyOn(console, "info").mockImplementation(() => {}),
        jest.spyOn(console, "warn").mockImplementation(() => {}),
        jest.spyOn(console, "error").mockImplementation(() => {}),
      ];
      renderControl();
      await issue();
      fireEvent.click(
        screen.getByRole("button", { name: /reveal external id for acme/i }),
      );
      fireEvent.click(
        screen.getByRole("button", { name: /copy external id for acme/i }),
      );
      await waitFor(() => expect(mockWriteText).toHaveBeenCalled());
      mockWriteText.mockRejectedValue(new Error("denied"));
      fireEvent.click(
        screen.getByRole("button", { name: /copy external id for acme/i }),
      );
      await waitFor(() =>
        expect(screen.getByTestId("org-external-id-error")).toBeInTheDocument(),
      );

      const logged = JSON.stringify(
        spies.flatMap((spy) => spy.mock.calls.map(String)),
      );
      expect(logged).not.toContain(EXTERNAL_ID);
      spies.forEach((spy) => spy.mockRestore());
    });
  });
});
